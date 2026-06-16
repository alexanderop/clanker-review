// Unit tests: structural (manifests + frontmatter + reviewer files) and
// behavioral (each lib module). Zero-token, zero-dependency.

import { readFileSync, mkdtempSync, rmSync, readFileSync as read } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TestRun } from "../lib/runner.mjs";
import { fromPluginRoot } from "../lib/paths.mjs";

import { assessRiskTier, isSecuritySensitiveFile, rosterFor, TIER_ROSTERS } from "../../lib/risk.mjs";
import { parseDiff, filterEntries, isNoise } from "../../lib/diff.mjs";
import { parseFindings, extractJsonBlock, countBySeverity } from "../../lib/findings.mjs";
import { dedupeFindings, decideVerdict, buildReview } from "../../lib/report.mjs";
import { buildArgs, parseEnvelope } from "../../lib/spawn.mjs";
import { buildRecord, recordTelemetry } from "../../lib/telemetry.mjs";

const run = new TestRun();
const json = (p) => JSON.parse(readFileSync(fromPluginRoot(p), "utf8"));

// ---- Structural -----------------------------------------------------------
run.section("Structural: manifests");
let plugin, market, pkg;
try {
  plugin = json(".claude-plugin/plugin.json");
  market = json(".claude-plugin/marketplace.json");
  pkg = json("package.json");
  run.pass("all three manifests are valid JSON");
} catch (e) {
  run.fail("manifests parse", e.message);
}
if (plugin && market && pkg) {
  run.check(plugin.name === "orchestra", "plugin.json name is 'orchestra'");
  run.check(
    plugin.version === pkg.version && plugin.version === market.plugins[0].version,
    "version agrees across plugin.json, package.json, marketplace.json",
    `${plugin.version} / ${pkg.version} / ${market.plugins[0].version}`
  );
  run.check(
    plugin.mcpServers?.orchestra?.args?.[0]?.includes("orchestra-server.mjs"),
    "plugin.json wires the orchestra MCP server"
  );
}

run.section("Structural: SKILL.md frontmatter");
const skill = readFileSync(fromPluginRoot("skills/review/SKILL.md"), "utf8");
const fm = skill.match(/^---\n([\s\S]*?)\n---/);
run.check(!!fm, "SKILL.md has YAML frontmatter");
if (fm) {
  const nameLine = fm[1].match(/^name:\s*(.+)$/m);
  const descLine = fm[1].match(/^description:\s*(.+)$/m);
  run.check(nameLine && nameLine[1].trim() === "review", "skill name is 'review' (matches dir)");
  run.check(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(nameLine?.[1].trim() || ""), "skill name is kebab-case");
  run.check(descLine && descLine[1].trim().length > 0 && descLine[1].length <= 1024, "description present and <= 1024 chars");
}

run.section("Structural: reviewer prompt files");
for (const name of TIER_ROSTERS.full) {
  let exists = true;
  try {
    readFileSync(fromPluginRoot("reviewers", `${name}.md`), "utf8");
  } catch {
    exists = false;
  }
  run.check(exists, `reviewers/${name}.md exists for roster specialist '${name}'`);
}
const shared = readFileSync(fromPluginRoot("reviewers/REVIEWER_SHARED.md"), "utf8");
run.check(shared.includes('"findings"'), "REVIEWER_SHARED.md documents the findings JSON contract");
run.check(/critical/.test(shared) && /warning/.test(shared) && /suggestion/.test(shared), "REVIEWER_SHARED.md documents the severity ladder");

// ---- Behavioral: risk -----------------------------------------------------
run.section("Behavioral: risk tiering");
const mk = (path, add, rem = 0) => ({ path, addedLines: add, removedLines: rem });
run.check(assessRiskTier([mk("a.js", 5)]).tier === "trivial", "5 lines / 1 file -> trivial");
run.check(JSON.stringify(rosterFor("trivial")) === JSON.stringify(["code-quality"]), "trivial roster is [code-quality]");
run.check(assessRiskTier([mk("a.js", 40), mk("b.js", 20)]).tier === "lite", "60 lines / 2 files -> lite");
run.check(assessRiskTier([mk("a.js", 300)]).tier === "full", "300 lines -> full");
run.check(assessRiskTier([mk("src/auth/login.ts", 8)]).tier === "full", "small change to auth/ -> full (security override)");
run.check(assessRiskTier(Array.from({ length: 51 }, (_, i) => mk(`f${i}.js`, 0, 0))).tier === "full", "51 files -> full (file-count trigger)");
run.check(assessRiskTier([mk("a.js", 10)]).tier === "trivial", "exactly 10 lines -> trivial (boundary)");
run.check(assessRiskTier([mk("a.js", 11)]).tier === "lite", "11 lines -> lite (boundary)");
run.check(assessRiskTier([mk("a.js", 200)]).models["documentation"] === "haiku", "full tier assigns haiku to documentation");
run.check(isSecuritySensitiveFile("lib/crypto/hash.ts") && !isSecuritySensitiveFile("lib/util/date.ts"), "isSecuritySensitiveFile matches crypto, not util");

// ---- Behavioral: diff -----------------------------------------------------
run.section("Behavioral: diff parsing + noise filter");
const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
index 111..222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,3 @@
 const x = 1;
-const y = 2;
+const y = 3;
+const z = 4;
diff --git a/package-lock.json b/package-lock.json
index 333..444 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1 +1 @@
-old
+new
`;
const parsed = parseDiff(sampleDiff);
run.check(parsed.length === 2, "parseDiff finds 2 files");
const app = parsed.find((e) => e.path === "src/app.ts");
run.check(app && app.addedLines === 2 && app.removedLines === 1, "src/app.ts counts +2/-1", JSON.stringify(app && { a: app.addedLines, r: app.removedLines }));
const filtered = filterEntries(parsed);
run.check(filtered.kept.length === 1 && filtered.kept[0].path === "src/app.ts", "lockfile filtered, source kept");
run.check(isNoise({ path: "vendor/x.min.js" }).noise, ".min.js is noise");
run.check(isNoise({ path: "a.css" }).noise === false, "normal .css is not noise");
run.check(isNoise({ path: "gen/api.ts", addedContent: "// @generated by tool" }).noise, "@generated file is noise");
run.check(isNoise({ path: "db/migrate/001.ts", addedContent: "// @generated" }).noise === false, "migration with @generated is kept (exemption)");
run.check(parseDiff("").length === 0, "empty diff -> 0 entries");

// ---- Behavioral: findings -------------------------------------------------
run.section("Behavioral: findings parsing");
const fThree = parseFindings('prose\n```json\n{"findings":[{"severity":"critical","file":"a","line":1,"title":"x"},{"severity":"warning","title":"y"},{"severity":"suggestion","title":"z"}]}\n```', "security");
run.check(fThree.findings.length === 3, "parses 3 findings");
run.check(fThree.findings.every((f) => f.reviewer === "security"), "tags reviewer name");
run.check(parseFindings("no block here", "perf").findings.length === 0, "no block -> [] (LGTM)");
run.check(parseFindings("```json\n{bad json}\n```", "perf").findings.length === 0, "malformed json -> [] no throw");
run.check(parseFindings('```json\n{"findings":[{"severity":"blocker","title":"t"}]}\n```').findings[0].severity === "critical", "unknown severity 'blocker' -> critical");
run.check(parseFindings('```json\n{"findings":[{"title":"t"}]}\n```').findings[0].severity === "suggestion", "missing severity -> suggestion");
const twoBlocks = extractJsonBlock("```json\n{\"findings\":[]}\n```\nthen\n```json\n{\"findings\":[{\"title\":\"real\"}]}\n```");
run.check(twoBlocks.includes("real"), "extractJsonBlock picks the LAST block");
run.check(countBySeverity(fThree.findings).critical === 1, "countBySeverity counts critical");

// ---- Behavioral: report ---------------------------------------------------
run.section("Behavioral: report + rubric");
run.check(decideVerdict([]).decision === "approved", "empty -> approved");
run.check(decideVerdict([{ severity: "suggestion" }]).decision === "approved", "only suggestions -> approved");
run.check(decideVerdict([{ severity: "warning" }]).decision === "approved_with_comments", "1 warning -> approved_with_comments");
run.check(decideVerdict([{ severity: "warning" }, { severity: "warning" }]).decision === "minor_issues", "2 warnings -> minor_issues");
run.check(decideVerdict([{ severity: "critical" }]).decision === "significant_concerns", "1 critical -> significant_concerns (blocks)");
run.check(decideVerdict([{ severity: "critical" }]).blocks === true, "critical verdict blocks");
const dupes = dedupeFindings([
  { severity: "warning", file: "a.js", line: 1, title: "Same Issue", reviewer: "security" },
  { severity: "warning", file: "a.js", line: 1, title: "same issue", reviewer: "code-quality" },
]);
run.check(dupes.length === 1, "duplicate file+line+title collapses to 1");
run.check(dupes[0].reviewers.length === 2, "merged finding records both reviewers");
const review = buildReview({ findings: [{ severity: "critical", file: "a.js", line: 2, title: "Boom", detail: "bad" }], meta: { tier: "full" } });
run.check(review.decision === "significant_concerns" && review.markdown.includes("Boom"), "buildReview renders + decides");
run.check(buildReview({ findings: [] }).markdown.includes("LGTM"), "empty review renders LGTM");

// ---- Behavioral: spawn (pure parts) ---------------------------------------
run.section("Behavioral: spawn argv + envelope");
const args = buildArgs({ model: "sonnet" });
run.check(args.includes("--strict-mcp-config"), "argv includes --strict-mcp-config (recursion guard)");
const mcpIdx = args.indexOf("--mcp-config");
run.check(mcpIdx >= 0 && args[mcpIdx + 1] === "{}", "argv passes empty --mcp-config (recursion guard)");
run.check(args.includes("--disallowedTools") && args[args.indexOf("--disallowedTools") + 1] === "mcp__*", "argv disallows mcp__* (recursion guard)");
run.check(args.includes("--permission-mode") && args[args.indexOf("--permission-mode") + 1] === "dontAsk", "argv runs non-interactive (dontAsk)");
run.check(args.includes("--fallback-model"), "sonnet gets a fallback model");
const env = parseEnvelope(JSON.stringify({ result: "ok```json\n{}\n```", usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.02 }));
run.check(env.costUsd === 0.02 && env.usage.input_tokens === 10, "parseEnvelope extracts cost + usage");
run.check(parseEnvelope("raw text not json").result === "raw text not json", "parseEnvelope falls back to raw text");

// ---- Behavioral: telemetry ------------------------------------------------
run.section("Behavioral: telemetry");
run.check(buildRecord({ tier: "full", costUsd: 1.2 }).tier === "full", "buildRecord carries tier");
run.check(buildRecord({}).costUsd === 0, "buildRecord defaults costUsd to 0");
const tdir = mkdtempSync(join(tmpdir(), "orch-tel-"));
const tpath = join(tdir, "t.jsonl");
process.env.ORCHESTRA_TELEMETRY_PATH = tpath;
recordTelemetry({ ts: "2026-01-01T00:00:00Z", tier: "lite" });
recordTelemetry({ ts: "2026-01-01T00:00:01Z", tier: "full" });
const lines = read(tpath, "utf8").trim().split("\n");
run.check(lines.length === 2, "two records -> two JSONL lines (append)");
run.check(JSON.parse(lines[0]).tier === "lite" && JSON.parse(lines[1]).tier === "full", "records are parseable + ordered");
delete process.env.ORCHESTRA_TELEMETRY_PATH;
const okBad = recordTelemetry({ ts: "x", cwd: "/proc/nonexistent-readonly/orchestra-xyz" });
run.check(okBad === false || okBad === true, "recordTelemetry never throws on bad path");
rmSync(tdir, { recursive: true, force: true });

run.summary();
process.exit(run.exitCode());
