#!/usr/bin/env node
// Zero-dependency MCP server for Orchestra. Speaks the MCP stdio transport
// directly (newline-delimited JSON-RPC 2.0) so the plugin works the moment it's
// copied into ~/.claude/plugins/cache — no `npm install` step.
//
// It exposes the deterministic + orchestration surface the /review coordinator
// drives:
//   - get_diff          → filtered diff + risk tier, materialized to a temp dir
//   - spawn_reviewers    → fan out to concurrent `claude -p` specialists
//   - record_telemetry   → append a run record to local JSONL (never throws)
//   - orchestra_health   → trivial liveness probe
//
// All real logic lives in lib/*.mjs; this file is the protocol shell + wiring.

import { createInterface } from "node:readline";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getDiff } from "../lib/diff.mjs";
import { spawnReviewers } from "../lib/spawn.mjs";
import { recordTelemetry } from "../lib/telemetry.mjs";
import { buildReview } from "../lib/report.mjs";

const SERVER = { name: "orchestra", version: "0.1.0" };
const PROTOCOL_VERSION = "2024-11-05";

// ---- tool result helpers --------------------------------------------------

const ok = (text) => ({ content: [{ type: "text", text }] });
const okJson = (obj) => ok(JSON.stringify(obj, null, 2));
const fail = (obj) => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
});

// ---- tool definitions -----------------------------------------------------

const TOOLS = [
  {
    name: "orchestra_health",
    description:
      "Liveness probe. Returns a ready marker. Useful to confirm the Orchestra MCP server is wired correctly.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ok("orchestra ready"),
  },
  {
    name: "get_diff",
    description:
      "Acquire the change set to review. Runs `git diff` (working tree by default, or a supplied range like 'main..HEAD'), filters noise (lockfiles, minified/bundled, generated files — migrations exempt), assesses a risk tier (trivial/lite/full), and materializes per-file patches + a shared-context file to a temp dir. Returns { tier, roster, models, changedFiles, diffDir, sharedContextPath, stats }.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          description:
            "Optional git range or revision (e.g. 'main..HEAD', 'HEAD~3'). Omit to review the working tree (staged + unstaged).",
        },
        cwd: {
          type: "string",
          description: "Optional repository working directory. Defaults to the server's CWD.",
        },
      },
    },
    handler: async (args) => {
      const result = await getDiff({ range: args.range, cwd: args.cwd });
      if (result.changedFiles.length === 0) {
        return okJson({ ...result, note: "No reviewable changes after noise filtering." });
      }
      return okJson(result);
    },
  },
  {
    name: "spawn_reviewers",
    description:
      "Fan out to specialized code reviewers by spawning concurrent read-only `claude -p` subprocesses, one per roster entry. Each specialist reviews the materialized diff and returns structured findings. Returns { findings, perReviewer, totals } where totals aggregates token usage and cost. Sub-reviewers are recursion-isolated (they cannot call spawn_reviewers).",
    inputSchema: {
      type: "object",
      properties: {
        roster: {
          type: "array",
          items: { type: "string" },
          description:
            "Specialist names to run (e.g. ['security','performance','code-quality','documentation']). Typically the roster returned by get_diff.",
        },
        diffDir: { type: "string", description: "diffDir from get_diff." },
        sharedContextPath: {
          type: "string",
          description: "sharedContextPath from get_diff.",
        },
        models: {
          type: "object",
          description:
            "Optional map of specialist name → model alias (e.g. { security: 'sonnet', documentation: 'haiku' }). Falls back to per-specialist defaults.",
        },
        cwd: {
          type: "string",
          description: "Repository working directory the reviewers should read from.",
        },
      },
      required: ["roster", "diffDir", "sharedContextPath"],
    },
    handler: async (args) => {
      if (!Array.isArray(args.roster) || args.roster.length === 0) {
        return fail({ success: false, error: "roster must be a non-empty array of specialist names." });
      }
      const result = await spawnReviewers({
        roster: args.roster,
        diffDir: args.diffDir,
        sharedContextPath: args.sharedContextPath,
        models: args.models || {},
        cwd: args.cwd,
      });
      return okJson(result);
    },
  },
  {
    name: "emit_review",
    description:
      "Render and persist the final consolidated review. Pass the CURATED findings (after you've deduped intent, dropped speculation, re-categorized, and verified). This tool deterministically dedupes exact file+line+title repeats, applies the approval rubric (approved / approved_with_comments / minor_issues / significant_concerns), renders the markdown, and writes it to .orchestra/reviews/<timestamp>.md. Returns { markdown, decision, blocks, counts, reviewPath }.",
    inputSchema: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          description:
            "Curated findings: [{ severity: 'critical'|'warning'|'suggestion', file, line, title, detail, reviewer }].",
          items: { type: "object" },
        },
        tier: { type: "string" },
        reviewers: { type: "array", items: { type: "string" } },
        range: { type: "string" },
        totals: { type: "object", description: "Optional telemetry totals from spawn_reviewers." },
        cwd: { type: "string" },
      },
      required: ["findings"],
    },
    handler: async (args) => {
      const generatedAt = new Date().toISOString();
      const review = buildReview({
        findings: Array.isArray(args.findings) ? args.findings : [],
        meta: {
          tier: args.tier,
          reviewers: args.reviewers,
          range: args.range,
          totals: args.totals,
          generatedAt,
        },
      });

      let reviewPath = null;
      try {
        const dir = join(args.cwd || process.cwd(), ".orchestra", "reviews");
        mkdirSync(dir, { recursive: true });
        reviewPath = join(dir, `${generatedAt.replace(/[:.]/g, "-")}.md`);
        writeFileSync(reviewPath, review.markdown, "utf8");
      } catch (err) {
        // Persisting is best-effort; the markdown is still returned for in-session rendering.
        reviewPath = `(. not written: ${err.message})`;
      }

      return okJson({
        markdown: review.markdown,
        decision: review.decision,
        blocks: review.blocks,
        counts: review.counts,
        reviewPath,
      });
    },
  },
  {
    name: "record_telemetry",
    description:
      "Append one review-run record to local telemetry (.orchestra/telemetry.jsonl). Fire-and-forget: failures are swallowed and never block the review. Pass the run summary fields you have.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string" },
        reviewers: { type: "array", items: { type: "string" } },
        findingsBySeverity: { type: "object" },
        tokens: { type: "object" },
        costUsd: { type: "number" },
        durationMs: { type: "number" },
        cwd: { type: "string" },
      },
    },
    handler: async (args) => {
      const written = recordTelemetry(args);
      return okJson({ recorded: written });
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// ---- JSON-RPC stdio loop --------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize":
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER,
          },
        });
      case "notifications/initialized":
        return; // notification, no response
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          },
        });
      case "tools/call": {
        const tool = TOOL_BY_NAME.get(params?.name);
        if (!tool) {
          return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
        }
        try {
          const result = await tool.handler(params.arguments || {});
          return send({ jsonrpc: "2.0", id, result });
        } catch (err) {
          // Tool-level failures are reported as MCP tool errors, not transport errors,
          // so the coordinator sees a structured message rather than a dead server.
          return send({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: `Tool "${params?.name}" failed: ${err?.message}` }] },
          });
        }
      }
      default:
        if (isNotification) return;
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (isNotification) return;
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: `Internal error: ${err?.message}` } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // ignore unparseable lines
  }
  // handle() is async; serialize is not required because each call writes a
  // complete response line, and the MCP client correlates by id.
  handle(msg);
});
