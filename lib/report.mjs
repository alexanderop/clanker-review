// Consolidated-review rendering + the approval rubric. Pure functions — the
// coordinator (the /review skill) does the *intelligent* judging (drop
// speculation, re-categorize, verify by reading source), then hands the curated
// findings here for deterministic dedup, verdict, and markdown rendering.

import { SEVERITY_RANK, countBySeverity } from "./findings.mjs";

// Approval decisions, biased toward approval (Cloudflare's rubric). `blocks`
// drives whether the review should gate a merge.
export const VERDICTS = {
  approved: { label: "Approved", blocks: false },
  approved_with_comments: { label: "Approved with comments", blocks: false },
  minor_issues: { label: "Minor issues", blocks: false },
  significant_concerns: { label: "Significant concerns", blocks: true },
};

function dedupeKey(f) {
  const title = (f.title || "").trim().toLowerCase().replace(/\s+/g, " ");
  return `${f.file || ""}:${f.line ?? ""}:${title}`;
}

// Collapse findings that multiple reviewers raised about the same file+line+title
// into one, recording every reviewer that flagged it.
export function dedupeFindings(findings) {
  const byKey = new Map();
  for (const f of findings) {
    const key = dedupeKey(f);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...f, reviewers: [f.reviewer].filter(Boolean) });
    } else {
      if (f.reviewer && !existing.reviewers.includes(f.reviewer)) existing.reviewers.push(f.reviewer);
      // Keep the most severe label if reviewers disagree.
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[existing.severity]) existing.severity = f.severity;
    }
  }
  return [...byKey.values()];
}

// Apply the approval rubric to a set of (already deduped) findings.
export function decideVerdict(findings) {
  const counts = countBySeverity(findings);
  let decision;
  if (counts.critical > 0) decision = "significant_concerns";
  else if (counts.warning >= 2) decision = "minor_issues";
  else if (counts.warning === 1) decision = "approved_with_comments";
  else decision = "approved";
  return { decision, blocks: VERDICTS[decision].blocks, counts };
}

const SEVERITY_HEADINGS = {
  critical: "🔴 Critical",
  warning: "🟠 Warnings",
  suggestion: "🔵 Suggestions",
};

function renderFinding(f) {
  const loc = f.file ? ` \`${f.file}${f.line != null ? `:${f.line}` : ""}\`` : "";
  const who = f.reviewers && f.reviewers.length ? ` _(${f.reviewers.join(", ")})_` : "";
  const lines = [`- **${f.title}**${loc}${who}`];
  if (f.detail) lines.push(`  ${f.detail.replace(/\n/g, "\n  ")}`);
  return lines.join("\n");
}

// Render the full consolidated review markdown.
//   meta: { tier, reviewers, generatedAt, totals, range }
export function renderReport({ findings, decision, counts, meta = {} } = {}) {
  const verdict = VERDICTS[decision] || VERDICTS.approved;
  const lines = [];

  lines.push(`# Orchestra review — ${verdict.label}`);
  lines.push("");
  if (meta.generatedAt) lines.push(`_Generated ${meta.generatedAt}${meta.range ? ` · ${meta.range}` : ""}_`);
  const bits = [];
  if (meta.tier) bits.push(`tier: **${meta.tier}**`);
  if (Array.isArray(meta.reviewers) && meta.reviewers.length) bits.push(`reviewers: ${meta.reviewers.join(", ")}`);
  if (counts) bits.push(`${counts.critical} critical · ${counts.warning} warning · ${counts.suggestion} suggestion`);
  if (bits.length) lines.push(bits.join(" · "));
  lines.push("");

  if (!findings || findings.length === 0) {
    lines.push("No issues found. LGTM. ✅");
    lines.push("");
  } else {
    const sorted = [...findings].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
    for (const sev of ["critical", "warning", "suggestion"]) {
      const group = sorted.filter((f) => f.severity === sev);
      if (group.length === 0) continue;
      lines.push(`## ${SEVERITY_HEADINGS[sev]} (${group.length})`);
      lines.push("");
      for (const f of group) lines.push(renderFinding(f));
      lines.push("");
    }
  }

  if (meta.totals && typeof meta.totals.costUsd === "number") {
    lines.push("---");
    lines.push(
      `_Cost: $${meta.totals.costUsd.toFixed(4)} · ${(meta.totals.inputTokens || 0) + (meta.totals.outputTokens || 0)} tokens_`
    );
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// One-shot: dedupe → verdict → render. Returns { markdown, decision, blocks, counts, findings }.
export function buildReview({ findings, meta } = {}) {
  const deduped = dedupeFindings(findings || []);
  const { decision, blocks, counts } = decideVerdict(deduped);
  const markdown = renderReport({ findings: deduped, decision, counts, meta });
  return { markdown, decision, blocks, counts, findings: deduped };
}
