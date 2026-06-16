// Model-backed smoke test (manual, ~$0.01, needs `claude` auth):
//   npm run test:e2e
// Spawns a real `claude -p --plugin-dir <repo>` and asserts the plugin loads with
// its MCP server registered and no plugin errors. NOT part of `npm test`.

import { spawnSync } from "node:child_process";
import { pluginDir } from "../lib/paths.mjs";
import { TestRun } from "../lib/runner.mjs";

const run = new TestRun();
run.section("E2E: plugin loads under claude -p");

const res = spawnSync(
  "claude",
  [
    "-p",
    "say 'ok' and stop",
    "--plugin-dir",
    pluginDir,
    "--setting-sources",
    "project",
    "--max-turns",
    "1",
    "--output-format",
    "stream-json",
    "--verbose",
  ],
  { encoding: "utf8", timeout: 120000 }
);

if (res.error) {
  run.fail("claude invocation", res.error.message + " (is `claude` installed and authed?)");
  run.summary();
  process.exit(run.exitCode());
}

let init = null;
let pluginErrors = null;
for (const line of (res.stdout || "").split("\n")) {
  const t = line.trim();
  if (!t) continue;
  try {
    const evt = JSON.parse(t);
    if (evt.type === "system" && (evt.subtype === "init" || evt.session_id)) init = init || evt;
    if (evt.plugin_errors) pluginErrors = evt.plugin_errors;
  } catch {
    /* ignore non-JSON */
  }
}

run.check(!!init, "received a system/init event");
const plugins = JSON.stringify(init?.plugins || init || {});
run.check(plugins.includes("orchestra"), "init lists the orchestra plugin", plugins.slice(0, 400));
run.check(!pluginErrors || pluginErrors.length === 0, "no plugin_errors reported", JSON.stringify(pluginErrors));

run.summary();
process.exit(run.exitCode());
