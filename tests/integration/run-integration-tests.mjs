// Integration tests: cross-file consistency, the live MCP stdio round-trip
// (including spawn_reviewers driven against the mock `claude` binary), and a real
// getDiff against a throwaway git repo. Zero real tokens.

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TestRun } from "../lib/runner.mjs";
import { fromPluginRoot } from "../lib/paths.mjs";
import { rpc, resultText, isToolError } from "../lib/mcp.mjs";
import { getDiff } from "../../lib/diff.mjs";

const run = new TestRun();
const json = (p) => JSON.parse(readFileSync(fromPluginRoot(p), "utf8"));

// ---- Cross-file consistency ----------------------------------------------
run.section("Integration: manifest + path consistency");
const plugin = json(".claude-plugin/plugin.json");
const market = json(".claude-plugin/marketplace.json");
const pkg = json("package.json");
run.check(
  plugin.version === pkg.version && plugin.version === market.plugins[0].version,
  "version agrees across all three manifests"
);
run.check(plugin.name === market.name && plugin.name === market.plugins[0].name, "plugin name agrees across manifests");
const mcpPath = plugin.mcpServers.orchestra.args[0].replace("${CLAUDE_PLUGIN_ROOT}/", "");
run.check(existsSync(fromPluginRoot(mcpPath)), `plugin.json MCP path exists: ${mcpPath}`);

// ---- Live MCP round-trip --------------------------------------------------
run.section("Integration: MCP wire protocol");
{
  const { byId } = await rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "orchestra_health", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
  ]);
  run.check(byId.get(1)?.result?.serverInfo?.name === "orchestra", "initialize returns serverInfo");
  const tools = (byId.get(2)?.result?.tools || []).map((t) => t.name);
  for (const t of ["get_diff", "spawn_reviewers", "emit_review", "record_telemetry", "orchestra_health"]) {
    run.check(tools.includes(t), `tools/list advertises ${t}`);
  }
  run.check(resultText(byId.get(3)).includes("orchestra ready"), "orchestra_health responds");
  run.check(byId.get(4)?.error?.code === -32602, "unknown tool -> -32602");
}

// ---- emit_review + record_telemetry through MCP ---------------------------
run.section("Integration: emit_review + record_telemetry");
{
  const tdir = mkdtempSync(join(tmpdir(), "orch-emit-"));
  const { byId } = await rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "emit_review",
        arguments: {
          cwd: tdir,
          tier: "full",
          reviewers: ["security", "code-quality"],
          findings: [
            { severity: "critical", file: "a.js", line: 3, title: "SQLi", detail: "bad", reviewer: "security" },
            { severity: "suggestion", file: "b.js", title: "rename", reviewer: "code-quality" },
          ],
        },
      },
    },
  ]);
  const out = JSON.parse(resultText(byId.get(2)));
  run.check(out.decision === "significant_concerns" && out.blocks === true, "emit_review applies blocking rubric for critical");
  run.check(out.markdown.includes("SQLi"), "emit_review markdown includes the finding");
  run.check(typeof out.reviewPath === "string" && existsSync(out.reviewPath), "emit_review writes the review file");

  const tel = await rpc(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "record_telemetry", arguments: { tier: "full", costUsd: 0.5 } },
      },
    ],
    { ORCHESTRA_TELEMETRY_PATH: join(tdir, "tel.jsonl") }
  );
  run.check(JSON.parse(resultText(tel.byId.get(2))).recorded === true, "record_telemetry writes a record");
  run.check(existsSync(join(tdir, "tel.jsonl")), "telemetry file created");
  rmSync(tdir, { recursive: true, force: true });
}

// ---- spawn_reviewers through MCP, driven by the mock claude binary --------
run.section("Integration: spawn_reviewers (mock claude)");
{
  const tdir = mkdtempSync(join(tmpdir(), "orch-spawn-"));
  const diffDir = join(tdir, "diff");
  mkdirSync(diffDir, { recursive: true });
  writeFileSync(join(diffDir, "src_example.js.patch"), "diff --git a/src/example.js b/src/example.js\n+const x = 1;\n", "utf8");
  const ctx = join(tdir, "ctx.txt");
  writeFileSync(ctx, "changed: src/example.js\n", "utf8");

  const mockBin = fromPluginRoot("tests/lib/mock-claude.mjs");
  const { byId } = await rpc(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "spawn_reviewers",
          arguments: { roster: ["code-quality", "security"], diffDir, sharedContextPath: ctx, cwd: tdir },
        },
      },
    ],
    { ORCHESTRA_CLAUDE_BIN: mockBin, ORCHESTRA_MOCK_BEHAVIOR: "findings" }
  );
  const out = JSON.parse(resultText(byId.get(2)));
  run.check(out.findings.length === 2, "two specialists -> two findings aggregated", JSON.stringify(out.perReviewer));
  run.check(Math.abs(out.totals.costUsd - 0.02) < 1e-9, "telemetry sums per-reviewer cost (0.01 * 2)");
  run.check(out.perReviewer.every((r) => r.status === "ok"), "both reviewers report ok status");
  run.check(out.findings.some((f) => f.reviewer === "security"), "findings tagged by reviewer name");

  // Failure isolation: a failing specialist does not sink the batch.
  const fail = await rpc(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "spawn_reviewers", arguments: { roster: ["code-quality"], diffDir, sharedContextPath: ctx, cwd: tdir } },
      },
    ],
    { ORCHESTRA_CLAUDE_BIN: mockBin, ORCHESTRA_MOCK_BEHAVIOR: "fail" }
  );
  const failOut = JSON.parse(resultText(fail.byId.get(2)));
  run.check(failOut.perReviewer[0].status === "error" && failOut.findings.length === 0, "failing specialist -> status error, batch still resolves");

  // Garbage output degrades to LGTM, not a crash.
  const garbage = await rpc(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "spawn_reviewers", arguments: { roster: ["code-quality"], diffDir, sharedContextPath: ctx, cwd: tdir } },
      },
    ],
    { ORCHESTRA_CLAUDE_BIN: mockBin, ORCHESTRA_MOCK_BEHAVIOR: "garbage" }
  );
  const garbageOut = JSON.parse(resultText(garbage.byId.get(2)));
  run.check(garbageOut.perReviewer[0].status === "ok" && garbageOut.findings.length === 0, "garbage output -> ok status, 0 findings (LGTM)");
  rmSync(tdir, { recursive: true, force: true });
}

// ---- Real getDiff against a throwaway git repo ----------------------------
run.section("Integration: getDiff over a real git repo");
{
  const repo = mkdtempSync(join(tmpdir(), "orch-repo-"));
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "app.js"), "const a = 1;\n", "utf8");
  writeFileSync(join(repo, "package-lock.json"), "{}\n", "utf8");
  git("add", "-A");
  git("commit", "-qm", "init");
  writeFileSync(join(repo, "app.js"), "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
  writeFileSync(join(repo, "package-lock.json"), '{"x":1}\n', "utf8");

  const result = await getDiff({ cwd: repo });
  run.check(result.changedFiles.length === 1, "getDiff keeps only app.js (lockfile filtered)", JSON.stringify(result.changedFiles.map((f) => f.path)));
  run.check(result.changedFiles[0].path === "app.js", "the kept file is app.js");
  run.check(result.tier === "trivial", "small change -> trivial tier");
  run.check(existsSync(result.sharedContextPath) && existsSync(result.changedFiles[0].patchFile), "patch + shared context materialized");
  rmSync(repo, { recursive: true, force: true });
}

run.summary();
process.exit(run.exitCode());
