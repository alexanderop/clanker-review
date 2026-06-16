// Fire-and-forget telemetry. Appends one JSON line per review run to a local
// JSONL file. Every I/O path is wrapped so a telemetry failure can NEVER throw
// into the review — recording is best-effort, the review is what matters.

import { appendFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";

// Resolve the telemetry file path. Overridable via env for tests / config.
export function telemetryPath(cwd) {
  if (process.env.ORCHESTRA_TELEMETRY_PATH) return process.env.ORCHESTRA_TELEMETRY_PATH;
  return join(cwd || process.cwd(), ".orchestra", "telemetry.jsonl");
}

// Build the normalized record. Pure — the caller supplies `ts` so tests can pin
// it and so we don't bury a wall-clock read inside otherwise-pure logic.
export function buildRecord(run = {}) {
  return {
    ts: run.ts || new Date().toISOString(),
    tier: run.tier || null,
    reviewers: Array.isArray(run.reviewers) ? run.reviewers : [],
    findingsBySeverity: run.findingsBySeverity || { critical: 0, warning: 0, suggestion: 0 },
    tokens: run.tokens || {},
    costUsd: typeof run.costUsd === "number" ? run.costUsd : 0,
    durationMs: typeof run.durationMs === "number" ? run.durationMs : null,
  };
}

// Append a run record. Returns true on success, false on any failure — never throws.
export function recordTelemetry(run = {}) {
  try {
    const path = telemetryPath(run.cwd);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(buildRecord(run)) + "\n", "utf8");
    return true;
  } catch (err) {
    // Best-effort: surface to stderr for debugging, but do not propagate.
    try {
      process.stderr.write(`orchestra: telemetry write failed: ${err?.message}\n`);
    } catch {
      /* ignore */
    }
    return false;
  }
}
