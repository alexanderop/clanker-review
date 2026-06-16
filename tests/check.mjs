// Zero-token entrypoint for `npm test`. Runs unit then integration; exits on the
// first failing suite. The model-backed e2e (tests/e2e/plugin-load.mjs) is
// deliberately excluded — it costs real tokens and needs `claude` auth.

import { spawnSync } from "node:child_process";
import { fromPluginRoot } from "./lib/paths.mjs";

const suites = [
  ["unit", "tests/unit/run-unit-tests.mjs"],
  ["integration", "tests/integration/run-integration-tests.mjs"],
];

for (const [label, rel] of suites) {
  console.log(`\n=== ${label} ===`);
  const res = spawnSync("node", [fromPluginRoot(rel)], { stdio: "inherit" });
  if (res.status !== 0) {
    console.error(`\n${label} suite failed.`);
    process.exit(res.status || 1);
  }
}

console.log("\nAll suites passed.");
