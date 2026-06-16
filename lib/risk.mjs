// Risk tiering and reviewer-roster selection. Pure functions — no I/O.
//
// A change set is classified into one of three tiers; the tier gates how many
// specialists run and which model each uses. Mirrors Cloudflare's assessRiskTier:
// don't send the dream team to review a typo, but always go full on anything
// security-sensitive.

// Paths that always force a full review regardless of size. Tokens are cheaper
// than a missed vulnerability.
export const SECURITY_SENSITIVE_PATTERNS = [
  /(^|\/)auth(\/|$)/i,
  /(^|\/)authz(\/|$)/i,
  /(^|\/)authentication(\/|$)/i,
  /(^|\/)authorization(\/|$)/i,
  /(^|\/)crypto(\/|$)/i,
  /(^|\/)security(\/|$)/i,
  /(^|\/)secrets?(\/|$)/i,
  /(^|\/)session(s)?(\/|$)/i,
  /(^|\/)password/i,
  /(^|\/)login/i,
  /(^|\/)oauth/i,
  /(^|\/)permissions?(\/|$)/i,
  /(^|\/)middleware(\/|$)/i,
];

export function isSecuritySensitiveFile(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  return SECURITY_SENSITIVE_PATTERNS.some((re) => re.test(path));
}

// Default model per specialist. Heavy reasoning for the code reviewers, a cheap
// model for text-heavy documentation review.
export const DEFAULT_MODELS = {
  security: "sonnet",
  performance: "sonnet",
  "code-quality": "sonnet",
  documentation: "haiku",
};

// Roster per tier — which specialists run.
export const TIER_ROSTERS = {
  trivial: ["code-quality"],
  lite: ["code-quality", "documentation"],
  full: ["security", "performance", "code-quality", "documentation"],
};

// Tier thresholds (inclusive upper bounds for the smaller tiers).
export const THRESHOLDS = {
  trivialLines: 10,
  trivialFiles: 20,
  liteLines: 100,
  liteFiles: 20,
  fullFiles: 50, // a change touching more than this many files is always full
};

function totals(entries) {
  let lines = 0;
  for (const e of entries) {
    lines += (e.addedLines || 0) + (e.removedLines || 0);
  }
  return { lines, files: entries.length };
}

// Returns { tier, roster, models, reason }.
export function assessRiskTier(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const { lines, files } = totals(list);
  const hasSecurity = list.some((e) => isSecuritySensitiveFile(e.path));

  let tier;
  let reason;
  if (hasSecurity) {
    tier = "full";
    reason = "security-sensitive path changed";
  } else if (files > THRESHOLDS.fullFiles) {
    tier = "full";
    reason = `${files} files changed (> ${THRESHOLDS.fullFiles})`;
  } else if (lines > THRESHOLDS.liteLines) {
    tier = "full";
    reason = `${lines} lines changed (> ${THRESHOLDS.liteLines})`;
  } else if (lines <= THRESHOLDS.trivialLines && files <= THRESHOLDS.trivialFiles) {
    tier = "trivial";
    reason = `${lines} lines / ${files} files (small, no sensitive paths)`;
  } else {
    tier = "lite";
    reason = `${lines} lines / ${files} files`;
  }

  return { tier, roster: rosterFor(tier), models: modelsFor(tier), reason, stats: { lines, files, hasSecurity } };
}

export function rosterFor(tier) {
  return [...(TIER_ROSTERS[tier] || TIER_ROSTERS.full)];
}

// Map a tier's roster to per-specialist model aliases.
export function modelsFor(tier) {
  const roster = rosterFor(tier);
  const out = {};
  for (const name of roster) {
    out[name] = DEFAULT_MODELS[name] || "sonnet";
  }
  return out;
}
