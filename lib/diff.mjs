// Diff acquisition + noise filtering. The pure pieces (parseDiff, filterEntries,
// isNoise) are exported and unit-tested directly; getDiff() shells out to git and
// materializes per-file patches + a shared-context file for the reviewers.

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

import { assessRiskTier } from "./risk.mjs";

// Files whose content is noise — never worth a reviewer's tokens.
export const NOISE_FILENAMES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "Pipfile.lock",
  "flake.lock",
  "composer.lock",
  "Gemfile.lock",
];

export const NOISE_EXTENSIONS = [".min.js", ".min.css", ".bundle.js", ".map"];

// Generated-file markers, scanned in a file's added content.
export const GENERATED_MARKERS = [/@generated\b/, /eslint-disable\b(?!-)/, /This file is auto-generated/i];

// Paths exempt from the generated-file rule: migration tools often stamp files
// as generated even though they contain schema changes that must be reviewed.
export const MIGRATION_EXEMPT = [/(^|\/)migrations?(\/|$)/i, /(^|\/)migrate(\/|$)/i, /(^|\/)db\/migrate(\/|$)/i];

function isMigration(path) {
  return MIGRATION_EXEMPT.some((re) => re.test(path));
}

// Decide whether a parsed entry is noise. Returns { noise: bool, reason }.
export function isNoise(entry) {
  const path = entry.path || "";
  const base = basename(path);

  if (NOISE_FILENAMES.includes(base)) return { noise: true, reason: "lockfile" };
  if (NOISE_EXTENSIONS.some((ext) => path.endsWith(ext))) return { noise: true, reason: "minified/bundled" };

  if (!isMigration(path)) {
    const added = entry.addedContent || "";
    if (GENERATED_MARKERS.some((re) => re.test(added))) return { noise: true, reason: "generated" };
  }
  return { noise: false };
}

// Parse unified `git diff` output into per-file entries:
//   { path, oldPath, addedLines, removedLines, patch, addedContent }
export function parseDiff(diffText) {
  if (!diffText || !diffText.trim()) return [];
  const chunks = diffText.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  const entries = [];

  for (const chunk of chunks) {
    const body = "diff --git " + chunk;
    const lines = body.split("\n");

    let oldPath = null;
    let newPath = null;
    let addedLines = 0;
    let removedLines = 0;
    const addedContent = [];

    // `diff --git a/x b/y` header gives both paths (handles renames before the +++/--- lines arrive).
    const header = lines[0].match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      oldPath = header[1];
      newPath = header[2];
    }

    for (const line of lines) {
      if (line.startsWith("+++ b/")) {
        newPath = line.slice(6);
      } else if (line.startsWith("--- a/")) {
        oldPath = line.slice(6);
      } else if (line.startsWith("rename to ")) {
        newPath = line.slice("rename to ".length);
      } else if (line.startsWith("rename from ")) {
        oldPath = line.slice("rename from ".length);
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        addedLines += 1;
        addedContent.push(line.slice(1));
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removedLines += 1;
      }
    }

    const path = (newPath && newPath !== "/dev/null" ? newPath : oldPath) || "unknown";
    entries.push({
      path,
      oldPath,
      addedLines,
      removedLines,
      patch: body.replace(/\n$/, ""),
      addedContent: addedContent.join("\n"),
    });
  }
  return entries;
}

// Drop noise entries; return { kept, dropped }.
export function filterEntries(entries) {
  const kept = [];
  const dropped = [];
  for (const e of entries) {
    const verdict = isNoise(e);
    if (verdict.noise) dropped.push({ path: e.path, reason: verdict.reason });
    else kept.push(e);
  }
  return { kept, dropped };
}

function sanitize(path) {
  return path.replace(/[^a-zA-Z0-9._-]/g, "_");
}

// Acquire, filter, classify, and materialize the change set.
export async function getDiff({ range, cwd } = {}) {
  const gitArgs = ["diff", "--no-color"];
  if (range) gitArgs.push(range);
  else gitArgs.push("HEAD"); // working tree (staged + unstaged) vs HEAD

  let raw = "";
  try {
    raw = execFileSync("git", gitArgs, {
      cwd: cwd || process.cwd(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(`git ${gitArgs.join(" ")} failed: ${err.message}`);
  }

  const parsed = parseDiff(raw);
  const { kept, dropped } = filterEntries(parsed);
  const risk = assessRiskTier(kept);

  // Materialize per-file patches + a shared context file to a temp dir.
  const root = mkdtempSync(join(tmpdir(), "orchestra-"));
  const diffDir = join(root, "diff");
  mkdirSync(diffDir, { recursive: true });

  const changedFiles = [];
  for (const e of kept) {
    const file = join(diffDir, sanitize(e.path) + ".patch");
    writeFileSync(file, e.patch, "utf8");
    changedFiles.push({ path: e.path, addedLines: e.addedLines, removedLines: e.removedLines, patchFile: file });
  }

  const sharedContextPath = join(root, "shared-mr-context.txt");
  const contextLines = [
    "# Orchestra review context",
    `range: ${range || "working tree (vs HEAD)"}`,
    `risk tier: ${risk.tier} (${risk.reason})`,
    `files changed: ${kept.length}`,
    "",
    "## Changed files",
    ...changedFiles.map((f) => `- ${f.path} (+${f.addedLines}/-${f.removedLines}) -> ${f.patchFile}`),
  ];
  if (dropped.length) {
    contextLines.push("", "## Filtered as noise", ...dropped.map((d) => `- ${d.path} (${d.reason})`));
  }
  writeFileSync(sharedContextPath, contextLines.join("\n") + "\n", "utf8");

  return {
    tier: risk.tier,
    roster: risk.roster,
    models: risk.models,
    reason: risk.reason,
    stats: risk.stats,
    changedFiles,
    droppedFiles: dropped,
    diffDir,
    sharedContextPath,
    root,
  };
}
