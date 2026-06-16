// spawn_reviewers fan-out engine. Spawns one read-only `claude -p` subprocess per
// specialist, concurrently, and aggregates their structured findings + telemetry.
//
// Critical invariants:
//   - Sub-reviewers are recursion-isolated: `--strict-mcp-config --mcp-config '{}'`
//     + `--disallowedTools mcp__*` ensures they can't see (or call) spawn_reviewers.
//   - Sub-reviewers are read-only: a tight --allowedTools allowlist + dontAsk.
//   - The prompt/context goes via STDIN to dodge ARG_MAX on large diffs.
//   - A slow/crashing specialist is isolated by a per-task timeout; the rest still return.

import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { parseFindings } from "./findings.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REVIEWERS_DIR = join(HERE, "..", "reviewers");

// Timeouts (ms). code-quality reads more files, so it gets a longer leash.
export const PER_TASK_TIMEOUT_MS = 5 * 60 * 1000;
export const PER_TASK_TIMEOUT_OVERRIDES = { "code-quality": 10 * 60 * 1000 };
export const OVERALL_TIMEOUT_MS = 25 * 60 * 1000;

const FALLBACK_MODELS = { sonnet: "haiku", opus: "sonnet" };

function readReviewerPrompt(name) {
  const shared = readFileSync(join(REVIEWERS_DIR, "REVIEWER_SHARED.md"), "utf8");
  const file = join(REVIEWERS_DIR, `${name}.md`);
  if (!existsSync(file)) throw new Error(`unknown specialist "${name}" — no reviewers/${name}.md`);
  const specialist = readFileSync(file, "utf8");
  return `${shared}\n\n---\n\n${specialist}`;
}

// Build the argv for one specialist's `claude -p`.
export function buildArgs({ model }) {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    "Read,Grep,Glob,Bash(grep:*)",
    "--disallowedTools",
    "mcp__*",
    "--strict-mcp-config",
    "--mcp-config",
    "{}",
    "--max-turns",
    "16",
  ];
  if (model) {
    args.push("--model", model);
    const fb = FALLBACK_MODELS[model];
    if (fb) args.push("--fallback-model", fb);
  }
  return args;
}

// Build the stdin prompt for a specialist: the task + embedded shared context.
function buildPrompt({ name, sharedContext, diffDir }) {
  return [
    `You are the **${name}** reviewer. Review the changes below for issues in your domain only.`,
    "",
    "Per-file patch files are in this directory (read the ones relevant to your domain with the Read tool):",
    `  ${diffDir}`,
    "",
    "You may also Read/Grep the actual source files in the repo to confirm a finding before reporting it.",
    "",
    "## Shared review context",
    "",
    sharedContext,
    "",
    "End your response with the required fenced json findings block.",
  ].join("\n");
}

// Default process runner. Returns { code, stdout, stderr, timedOut }. Injectable
// so the integration suite can drive a mock binary with no real tokens spent.
export function defaultRunClaude({ args, input, timeoutMs, cwd }) {
  const bin = process.env.ORCHESTRA_CLAUDE_BIN || "claude";
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: cwd || process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + `\nspawn error: ${err.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });

    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

// Parse the `claude -p --output-format json` envelope. Defensive: if it isn't the
// expected JSON object, fall back to treating the whole stdout as the result text.
export function parseEnvelope(stdout) {
  const text = (stdout || "").trim();
  if (!text) return { result: "", usage: {}, costUsd: 0 };
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return {
        result: typeof obj.result === "string" ? obj.result : text,
        usage: obj.usage || {},
        costUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : 0,
        model: obj.model,
      };
    }
  } catch {
    /* not JSON — treat as raw result text */
  }
  return { result: text, usage: {}, costUsd: 0 };
}

// Run one specialist end-to-end. Never rejects — returns a status-tagged record.
async function runOne({ name, model, prompt, cwd, runClaude }) {
  const timeoutMs = PER_TASK_TIMEOUT_OVERRIDES[name] || PER_TASK_TIMEOUT_MS;
  let systemPrompt;
  try {
    systemPrompt = readReviewerPrompt(name);
  } catch (err) {
    return { name, model, status: "error", findings: [], costUsd: 0, tokens: {}, error: err.message };
  }

  const args = [...buildArgs({ model }), "--append-system-prompt", systemPrompt];
  const res = await runClaude({ args, input: prompt, timeoutMs, cwd });

  if (res.timedOut) {
    return { name, model, status: "timeout", findings: [], costUsd: 0, tokens: {}, error: `exceeded ${timeoutMs}ms` };
  }
  if (res.code !== 0) {
    return {
      name,
      model,
      status: "error",
      findings: [],
      costUsd: 0,
      tokens: {},
      error: (res.stderr || `exit ${res.code}`).slice(0, 500),
    };
  }

  const env = parseEnvelope(res.stdout);
  const { findings, warning } = parseFindings(env.result, name);
  return {
    name,
    model: env.model || model,
    status: "ok",
    findings,
    costUsd: env.costUsd,
    tokens: { input: env.usage.input_tokens || 0, output: env.usage.output_tokens || 0 },
    warning,
  };
}

// Fan out across the roster concurrently and aggregate.
export async function spawnReviewers({ roster, diffDir, sharedContextPath, models = {}, cwd, runClaude } = {}) {
  const run = runClaude || defaultRunClaude;
  let sharedContext = "";
  try {
    sharedContext = readFileSync(sharedContextPath, "utf8");
  } catch {
    sharedContext = "(shared context unavailable)";
  }

  // The overall cap is a backstop. unref() so a still-pending cap timer never
  // keeps the process (and thus the MCP server) alive after the work is done; we
  // also clearTimeout once settled.
  let overallTimer;
  const overall = new Promise((resolve) => {
    overallTimer = setTimeout(() => resolve("__overall_timeout__"), OVERALL_TIMEOUT_MS);
    if (typeof overallTimer.unref === "function") overallTimer.unref();
  });

  const tasks = roster.map((name) => {
    const prompt = buildPrompt({ name, sharedContext, diffDir });
    const model = models[name] || "sonnet";
    return Promise.race([runOne({ name, model, prompt, cwd, runClaude: run }), overall]).then((r) =>
      r === "__overall_timeout__"
        ? { name, model, status: "timeout", findings: [], costUsd: 0, tokens: {}, error: "overall cap reached" }
        : r
    );
  });

  const settled = await Promise.all(tasks);
  clearTimeout(overallTimer);

  const findings = [];
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const perReviewer = [];
  for (const r of settled) {
    findings.push(...r.findings);
    costUsd += r.costUsd || 0;
    inputTokens += r.tokens?.input || 0;
    outputTokens += r.tokens?.output || 0;
    perReviewer.push({
      name: r.name,
      model: r.model,
      status: r.status,
      findings: r.findings.length,
      costUsd: r.costUsd || 0,
      tokens: r.tokens || {},
      ...(r.warning ? { warning: r.warning } : {}),
      ...(r.error ? { error: r.error } : {}),
    });
  }

  return {
    findings,
    perReviewer,
    totals: { costUsd, inputTokens, outputTokens, reviewers: settled.length },
  };
}
