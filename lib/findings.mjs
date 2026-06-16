// Findings parsing + severity model. Turns a specialist's raw `result` text into
// normalized, validated findings. Defensive by construction: never throws on bad
// input — a specialist that emits garbage degrades to "no findings" (LGTM) plus a
// parse warning, rather than failing the whole review.

// Severity ladder, ordered most → least serious. The coordinator's approval
// rubric keys off these.
export const SEVERITIES = ["critical", "warning", "suggestion"];
export const SEVERITY_RANK = { critical: 0, warning: 1, suggestion: 2 };

// Unknown/missing severities are downgraded to "suggestion" rather than dropped,
// so a mislabeled real issue still surfaces (just at low priority).
function normalizeSeverity(value) {
  if (typeof value !== "string") return "suggestion";
  const v = value.trim().toLowerCase();
  if (SEVERITIES.includes(v)) return v;
  if (v === "blocker" || v === "high" || v === "error") return "critical";
  if (v === "medium" || v === "warn") return "warning";
  if (v === "low" || v === "info" || v === "nit" || v === "nitpick") return "suggestion";
  return "suggestion";
}

// Extract the LAST fenced ```json block from a text blob. Specialists are told to
// end with their findings block; taking the last one avoids picking up a JSON
// example quoted earlier in their reasoning.
export function extractJsonBlock(text) {
  if (typeof text !== "string") return null;
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let match;
  let last = null;
  while ((match = fence.exec(text)) !== null) {
    last = match[1];
  }
  if (last !== null) return last.trim();

  // Fallback: a bare top-level object containing "findings".
  const bare = text.match(/\{[\s\S]*"findings"[\s\S]*\}/);
  return bare ? bare[0] : null;
}

// Parse one specialist's result text into normalized findings.
// Returns { findings: [...], warning?: string }.
export function parseFindings(resultText, reviewerName = "unknown") {
  const blockText = extractJsonBlock(resultText);
  if (blockText === null) {
    return { findings: [], warning: `no findings block from ${reviewerName} (treated as LGTM)` };
  }

  let parsed;
  try {
    parsed = JSON.parse(blockText);
  } catch {
    return { findings: [], warning: `unparseable findings block from ${reviewerName} (treated as LGTM)` };
  }

  const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : null;
  if (raw === null) {
    return { findings: [], warning: `findings block from ${reviewerName} had no array (treated as LGTM)` };
  }

  const findings = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    findings.push({
      severity: normalizeSeverity(item.severity),
      file: typeof item.file === "string" ? item.file : null,
      line: Number.isFinite(item.line) ? item.line : null,
      title: typeof item.title === "string" ? item.title.trim() : "(untitled finding)",
      detail: typeof item.detail === "string" ? item.detail.trim() : typeof item.body === "string" ? item.body.trim() : "",
      reviewer: reviewerName,
    });
  }
  return { findings };
}

// Count findings by severity. Useful for telemetry + the approval rubric.
export function countBySeverity(findings) {
  const counts = { critical: 0, warning: 0, suggestion: 0 };
  for (const f of findings) {
    if (counts[f.severity] !== undefined) counts[f.severity] += 1;
  }
  return counts;
}
