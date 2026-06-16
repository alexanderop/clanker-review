#!/usr/bin/env node
// A fake `claude` binary for integration tests — emits a canned `--output-format
// json` envelope so spawn_reviewers can be exercised end-to-end with zero tokens.
// Behavior is selected via ORCHESTRA_MOCK_BEHAVIOR:
//   findings (default) → one warning finding + usage/cost
//   empty              → { findings: [] }
//   garbage            → non-JSON stdout (exercises envelope fallback)
//   fail               → exit 1 with stderr
//   sleep              → hang (exercises per-task timeout)

import { setTimeout as sleep } from "node:timers/promises";

// Drain stdin (the prompt) so the parent's stdin.end() resolves cleanly.
for await (const _ of process.stdin) {
  /* ignore prompt content */
}

const behavior = process.env.ORCHESTRA_MOCK_BEHAVIOR || "findings";

if (behavior === "fail") {
  process.stderr.write("mock failure\n");
  process.exit(1);
}
if (behavior === "sleep") {
  await sleep(60_000);
  process.exit(0);
}
if (behavior === "garbage") {
  process.stdout.write("not json at all\n");
  process.exit(0);
}

const findings =
  behavior === "empty"
    ? []
    : [
        {
          severity: "warning",
          file: "src/example.js",
          line: 10,
          title: "Mock finding from a fake reviewer",
          detail: "This is emitted by the test mock to exercise the fan-out path.",
        },
      ];

const result = `Here is my review.\n\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\`\n`;
const envelope = {
  result,
  session_id: "mock-session",
  usage: { input_tokens: 100, output_tokens: 50 },
  total_cost_usd: 0.01,
  model: "mock-model",
  stop_reason: "end_turn",
};

process.stdout.write(JSON.stringify(envelope) + "\n");
process.exit(0);
