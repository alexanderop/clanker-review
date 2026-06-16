---
title: "feat: Orchestra — multi-agent code review plugin for Claude Code"
date: 2026-06-16
type: feat
status: draft
depth: deep
origin: STRATEGY.md
---

# feat: Orchestra — multi-agent code review plugin for Claude Code

## Summary

Build **Orchestra**, a marketplace-installable Claude Code plugin that mimics Cloudflare's orchestrated AI code review. A `/review` skill acts as the **coordinator**: it asks a bundled MCP server for a filtered diff + risk tier, then calls a custom `spawn_reviewers` MCP tool that **fans out by spawning concurrent `claude -p` headless subprocesses** — one per specialist (security, performance, code quality, documentation). Each specialist runs read-only with a tightly-scoped prompt including explicit "what NOT to flag" rules and returns structured findings. The coordinator then runs the dedup/judge pass, applies the critical/warning/suggestion severity rubric and approval decision, renders one structured review, and records token/cost telemetry.

The plugin is zero-dependency Node (`.mjs`), mirroring the `claude-code-memory` reference structure (JSON-RPC-over-stdio MCP server, `lib/` for pure logic, a zero-token test harness). v1 target is a **real tool for our own team**, installable from the Claude Code marketplace. Heavy resilience (circuit breakers, multi-provider failback) and org-scale CI posting are explicitly out of v1.

---

## Problem Frame

Per `STRATEGY.md`: a single generic AI reviewer pointed at a diff is either a noise firehose or too shallow to seriously cover security + performance + quality + docs at once. Cloudflare's answer was orchestration — a coordinator plus specialized sub-reviewers with strict scoping. Claude Code has no native equivalent packaged as an installable plugin, and the user has chosen to build their own rather than reuse `ce-code-review`, faithfully reproducing the Cloudflare architecture with `claude -p` standing in for OpenCode sessions.

**In scope (v1):** coordinator skill, `spawn_reviewers` fan-out via `claude -p`, four specialists, deterministic diff/filter/risk-tier MCP tools, dedup/judge pass, severity + approval rubric, local-first review output, token/cost telemetry, zero-dep test harness, marketplace packaging.

**Out of scope (v1):** see Scope Boundaries.

---

## Requirements

Traceable to `STRATEGY.md` (target problem, approach, tracks). R-IDs are plan-local.

- **R1** — A `/review` command runs an orchestrated review over the current change set (working tree or a supplied git range) and produces one consolidated review.
- **R2** — Fan-out is performed by a custom MCP tool (`spawn_reviewers`) that spawns concurrent `claude -p` subprocesses under the hood — not by native in-session subagents. (User-confirmed orchestration primitive.)
- **R3** — Four specialists ship in v1: security, performance, code quality, documentation; each with explicit "what to flag / what NOT to flag" discipline.
- **R4** — A deterministic pre-pass filters noise (lockfiles, minified/bundled/`.map`, vendored, generated-marker files) and exempts DB migrations from the generated-file rule.
- **R5** — Each change is classified into a risk tier (trivial / lite / full) that gates the reviewer roster and model tier.
- **R6** — Findings carry a severity (critical / warning / suggestion); the coordinator dedups, re-categorizes, applies a reasonableness filter, and emits an approval decision per a fixed rubric biased toward approval.
- **R7** — Sub-reviewers run read-only and cannot recursively invoke `spawn_reviewers`.
- **R8** — Per-run token usage and `total_cost_usd` are aggregated and recorded to local telemetry; telemetry never blocks or fails the review.
- **R9** — The plugin is installable from a Claude Code marketplace, zero-dependency, and testable without `npm install`.
- **R10** — Review output is local-first: rendered in-session and written to a file. (GitHub PR posting deferred.)

---

## High-Level Technical Design

### Component architecture

```mermaid
flowchart TD
    User([User: /review]) --> Skill["`/review` skill\n(COORDINATOR)"]
    Skill -->|MCP tools/call| MCP["orchestra MCP server\n(mcp/orchestra-server.mjs)\nJSON-RPC over stdio"]

    subgraph MCP_TOOLS [MCP tools]
      T1[get_diff]
      T2[spawn_reviewers]
      T3[record_telemetry]
    end
    MCP --- MCP_TOOLS

    T1 --> Ldiff[lib/diff.mjs + lib/risk.mjs]
    T2 --> Lspawn[lib/spawn.mjs]
    T3 --> Ltel[lib/telemetry.mjs]

    Lspawn -.spawns N concurrent.-> P1["claude -p\nsecurity (sonnet)"]
    Lspawn -.-> P2["claude -p\nperformance (sonnet)"]
    Lspawn -.-> P3["claude -p\ncode-quality (sonnet)"]
    Lspawn -.-> P4["claude -p\ndocumentation (haiku)"]

    P1 & P2 & P3 & P4 -->|--output-format json:\nresult + usage + total_cost_usd| Lspawn
    Lspawn -->|normalized findings + telemetry| Skill
    Skill -->|dedup / judge / rubric| Report[lib/report.mjs]
    Report --> Out["In-session review\n+ review file"]
```

### Review sequence

```mermaid
sequenceDiagram
    participant U as User
    participant C as Coordinator (/review skill)
    participant M as orchestra MCP server
    participant S as lib/spawn.mjs
    participant R as claude -p specialists

    U->>C: /review [range?]
    C->>M: get_diff(range)
    M-->>C: {tier, changedFiles[], diffDir, sharedContextPath}
    Note over C: trivial tier may short-circuit to a 2-reviewer pass
    C->>M: spawn_reviewers({tier, roster, diffDir, sharedContextPath})
    M->>S: fan out
    par concurrent, read-only, strict-mcp-config '{}'
        S->>R: claude -p (security)  --append-system-prompt, stdin=context
        S->>R: claude -p (performance)
        S->>R: claude -p (code-quality)
        S->>R: claude -p (documentation)
    end
    R-->>S: JSON {result(findings), usage, total_cost_usd}
    S-->>M: {findings[], telemetry}
    M-->>C: aggregated findings + telemetry
    C->>C: dedup, re-categorize, reasonableness filter, severity + approval rubric
    C->>M: record_telemetry(run summary)
    C-->>U: single structured review (in-session + written file)
```

### Risk-tier decision matrix

| Tier | Trigger | Roster | Sub-reviewer model |
|------|---------|--------|--------------------|
| **trivial** | ≤10 lines changed AND ≤20 files AND no security-sensitive paths | code-quality only | sonnet |
| **lite** | ≤100 lines AND ≤20 files | code-quality + documentation | sonnet / haiku |
| **full** | >100 lines OR >50 files OR any security-sensitive path (`auth/`, `crypto/`, etc.) | security + performance + code-quality + documentation | sonnet (docs: haiku) |

Security-sensitive paths always force `full` regardless of size — tokens are cheaper than a missed vulnerability.

---

## Output Structure

Greenfield plugin. Expected layout (per-unit `**Files:**` remain authoritative):

```
cloudflareReviewPlugin/
├── .claude-plugin/
│   ├── plugin.json              # manifest: name, version, mcpServers → orchestra-server.mjs
│   └── marketplace.json         # self-publishing single-plugin marketplace entry
├── package.json                 # private, type:module, zero-dep, test scripts
├── mcp/
│   └── orchestra-server.mjs      # JSON-RPC/stdio server; tools: get_diff, spawn_reviewers, record_telemetry
├── lib/
│   ├── diff.mjs                 # git diff acquisition + noise filtering + per-file patch/context writing
│   ├── risk.mjs                 # assessRiskTier + isSecuritySensitiveFile + roster selection
│   ├── spawn.mjs                # concurrent claude -p fan-out, timeouts, JSON parsing, telemetry aggregation
│   ├── findings.mjs             # parse specialist structured output → normalized findings; severity model
│   ├── report.mjs               # render consolidated review markdown + approval decision
│   └── telemetry.mjs            # append-only JSONL run records (never throws)
├── reviewers/
│   ├── REVIEWER_SHARED.md       # shared rules + structured-output contract + severity definitions
│   ├── security.md              # specialist prompt fragments (what to flag / what NOT to flag)
│   ├── performance.md
│   ├── code-quality.md
│   └── documentation.md
├── skills/
│   └── review/
│       └── SKILL.md             # the COORDINATOR: orchestration procedure + dedup/judge/rubric
├── tests/
│   ├── check.mjs                # npm test entrypoint (unit → integration)
│   ├── lib/{runner,paths,fs,mcp}.mjs   # zero-dep harness (copied from reference repo)
│   ├── unit/run-unit-tests.mjs
│   ├── integration/run-integration-tests.mjs
│   └── e2e/plugin-load.mjs      # model-backed smoke (manual, ~$0.01)
├── README.md
├── CHANGELOG.md
└── .gitignore
```

---

## Key Technical Decisions

- **KTD1 — Coordinator is the in-session `/review` skill, not a separate `claude -p` process.** The session's Claude is the coordinator; it calls the MCP tools and performs the dedup/judge pass directly. This is the idiomatic Claude Code mapping of Cloudflare's coordinator process and keeps v1 simple. The fan-out the user asked for still happens in a custom tool (`spawn_reviewers`). _(Alternative considered: a standalone `claude -p` coordinator spawned by a hook — deferred; adds process management with no v1 benefit.)_
- **KTD2 — Fan-out via `spawn_reviewers` MCP tool spawning `claude -p` subprocesses.** Directly honors the user's instruction to mirror Cloudflare's own fan-out tool. Each subprocess: `claude -p --output-format json --append-system-prompt <shared+specialist> --allowedTools "Read,Grep,Glob,Bash(grep:*)" --permission-mode dontAsk --model <tier> --fallback-model <…> --strict-mcp-config --mcp-config '{}' --disallowedTools "mcp__*"`. Prompt/diff context passed via **stdin** to dodge `ARG_MAX` (Cloudflare's E2BIG lesson). _(R2, R7)_
- **KTD3 — Recursion prevention is mandatory, not optional.** Sub-reviewers spawn with an empty strict MCP config and `mcp__*` disallowed so they can never see `spawn_reviewers`. Without this, every specialist could re-trigger a full fan-out. _(R7)_
- **KTD4 — Specialist prompts via `--append-system-prompt` from `reviewers/*.md`, not plugin `agents/*.md`.** `--append-system-prompt` preserves Claude Code's tool guidance while layering specialist + shared rules, and avoids depending on plugin-agent resolution inside an isolated subprocess. Each spawn concatenates `REVIEWER_SHARED.md` + `reviewers/<name>.md`. _(R3)_
- **KTD5 — Structured output as a fenced `json` block, parsed from `result`.** Cloudflare used XML; we use a `findings` JSON array (in a fenced block in the specialist's final message) because Node can parse it robustly without an XML dependency, preserving the zero-dep constraint. The contract lives in `REVIEWER_SHARED.md`. Telemetry comes from the subprocess's own `usage` + `total_cost_usd` JSON envelope. _(R6, R8; deviation from Cloudflare noted.)_
- **KTD6 — Zero runtime dependencies.** MCP server speaks JSON-RPC 2.0 over stdio by hand; `lib/` uses only `node:*` builtins; `spawn.mjs` uses `node:child_process`. Mirrors the reference repo so the plugin works the moment it's copied into the plugin cache — no install step. _(R9)_
- **KTD7 — Diff is materialized to a temp dir as per-file patches + one shared-context file.** Sub-reviewers read patch files relevant to their domain and a single shared context file rather than each receiving a duplicated full diff — Cloudflare's 7× token-duplication fix. _(R4, R8)_
- **KTD8 — Risk tier gates roster and model tier.** `assessRiskTier` runs in `get_diff`; coordinator spawns only the roster the tier warrants. Trivial fixes don't summon four frontier models. _(R5)_
- **KTD9 — Local-first output.** Review rendered in-session and written to a file (e.g. `.orchestra/reviews/<timestamp>.md`); telemetry appended to a local JSONL. No network/VCS calls in v1. _(R10)_

---

## Implementation Units

### U1. Plugin skeleton, manifests, and packaging

**Goal:** Stand up an installable, loadable (empty-behavior) plugin skeleton mirroring the reference repo.
**Requirements:** R9
**Dependencies:** none
**Files:** `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `package.json`, `.gitignore`, `README.md`, `CHANGELOG.md`
**Approach:** `plugin.json` with `name: orchestra`, `version: 0.1.0`, `description`, `author` (object form), and `mcpServers.orchestra` → `node "${CLAUDE_PLUGIN_ROOT}/mcp/orchestra-server.mjs"`. `marketplace.json` as a single-plugin marketplace (`source: "."`). `package.json` `private: true`, `type: module`, no deps, test scripts. Keep the single version string identical across all three manifests (later guarded by an integration test).
**Patterns to follow:** `/tmp/claude-code-memory/.claude-plugin/plugin.json`, `marketplace.json`, `package.json` verbatim in shape.
**Test scenarios:**
- All three manifests are valid JSON and agree on `name` and `version` (asserted in U10 integration tests).
- `Test expectation: none for U1 itself — pure scaffolding; consistency is enforced by U10.`
**Verification:** `claude --plugin-dir .` loads the plugin with the MCP server registered and no plugin errors (covered by U10 e2e once the server exists).

### U2. MCP server JSON-RPC scaffold

**Goal:** A zero-dep MCP server speaking JSON-RPC 2.0 over stdio, with tool registration plumbing and one trivial tool to prove the wire.
**Requirements:** R9
**Dependencies:** U1
**Files:** `mcp/orchestra-server.mjs`, test touchpoint via `tests/lib/mcp.mjs` (U10)
**Approach:** Copy the reference scaffold: `ok`/`fail` helpers, `TOOLS` array of `{name, description, inputSchema, handler}`, `TOOL_BY_NAME` map, `handle()` dispatch for `initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`, error codes `-32601/-32602/-32603`, stdin readline loop ignoring blank/unparseable lines, `#!/usr/bin/env node` shebang. Start with a single `ping`-style tool (e.g. `orchestra_health`) returning `ok("orchestra ready")` to validate the round-trip before real tools land.
**Patterns to follow:** `/tmp/claude-code-memory/mcp/memory-server.mjs` (protocol scaffold).
**Test scenarios:**
- `initialize` returns `protocolVersion`, `capabilities.tools`, and `serverInfo`.
- `tools/list` returns tool descriptors with `handler` stripped.
- `tools/call` on the health tool returns the expected `content[0].text`.
- `tools/call` on an unknown tool returns a `-32602` error.
- A notification (no `id`) produces no response line.
**Verification:** `tests/lib/mcp.mjs` drives a full initialize → list → call round-trip over real stdio.

### U3. Diff acquisition and noise filtering

**Goal:** Produce the change set the review operates on, filtered of noise, materialized as per-file patches + a shared-context file.
**Requirements:** R4, R7-adjacent (token economy), R10
**Dependencies:** U2
**Files:** `lib/diff.mjs`, `tests/unit/run-unit-tests.mjs` (cases)
**Approach:** `getDiff({range})` shells `git diff` (working tree by default, or a supplied `A..B` range) via `node:child_process`. Parse into entries `{path, addedLines, removedLines, patch}`. Filter: drop lockfiles (`bun.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `go.sum`, `poetry.lock`, `Pipfile.lock`, `flake.lock`), extensions (`.min.js`, `.min.css`, `.bundle.js`, `.map`), and generated files (scan first N lines for `@generated` / `eslint-disable` markers) — **but exempt DB migration paths** from the generated rule. Write each surviving patch to `<tmp>/diff/<sanitized-path>.patch` and a `shared-mr-context.txt` (changed-file list + metadata) to `<tmp>/`.
**Patterns to follow:** Cloudflare `NOISE_FILE_PATTERNS` / `NOISE_EXTENSIONS` lists; reference repo `lib/*.mjs` purity (config/env read at import, logic side-effect-isolated where possible).
**Test scenarios:**
- A diff containing `package-lock.json` + a `.ts` file yields only the `.ts` entry.
- A `*.min.js` and a `*.map` are filtered; a normal `.css` is kept.
- A file whose head contains `// @generated` is filtered.
- A file under a migrations path containing `@generated` is **kept** (migration exemption).
- `addedLines`/`removedLines` counts match a known fixture patch.
- Empty diff yields zero entries and a valid (empty) context file.
**Verification:** Given a fixture repo/diff, the temp dir contains exactly the expected patch files and a context file listing the kept paths.

### U4. Risk tiering and roster selection

**Goal:** Classify a change set into trivial / lite / full and select the reviewer roster + model tier.
**Requirements:** R5
**Dependencies:** U3
**Files:** `lib/risk.mjs`, `tests/unit/run-unit-tests.mjs` (cases)
**Approach:** Pure functions. `isSecuritySensitiveFile(path)` matches `auth/`, `crypto/`, and a configurable sensitive-path list. `assessRiskTier(entries)` → returns `{tier, roster, models}` using the decision matrix (full if >100 lines OR >50 files OR any sensitive file; trivial if ≤10 lines AND ≤20 files; else lite). `rosterFor(tier)` maps tier → specialist list + per-specialist model.
**Patterns to follow:** Cloudflare `assessRiskTier` (the simplified `packages/core/src/risk.ts` shape).
**Test scenarios:**
- 5 lines / 1 file / no sensitive → `trivial`, roster `[code-quality]`.
- 60 lines / 3 files → `lite`, roster `[code-quality, documentation]`.
- 300 lines / 4 files → `full`, four-specialist roster.
- 8 lines / 1 file but path is `src/auth/login.ts` → `full` (security override beats size).
- 51 files but only 9 total lines → `full` (file-count trigger).
- Boundary: exactly 10 lines / 20 files → `trivial`; exactly 11 lines → `lite`.
- `rosterFor('full')` assigns `haiku` to documentation and `sonnet` to the rest.
**Verification:** Each matrix row has a passing table-driven case including the security and boundary overrides.

### U5. Specialist prompts and shared review rules

**Goal:** Author the specialist prompt fragments and the shared rules + structured-output contract that make findings high-signal and parseable.
**Requirements:** R3, R6
**Dependencies:** none (content; consumed by U6/U7)
**Files:** `reviewers/REVIEWER_SHARED.md`, `reviewers/security.md`, `reviewers/performance.md`, `reviewers/code-quality.md`, `reviewers/documentation.md`
**Approach:** `REVIEWER_SHARED.md` defines: the severity ladder (critical = outage/exploitable, warning = measurable regression/concrete risk, suggestion = improvement), the **output contract** (final message must contain a fenced ```json block `{ "findings": [ {severity, file, line, title, detail} ] }`; empty array = LGTM), and global "only flag what's changed / no theoretical risks" rules. Each specialist file adds a focused **What to Flag** and **What NOT to Flag** section (mirroring Cloudflare's security example: flag injection/authz-bypass/secrets/insecure-crypto/missing-validation; do NOT flag theoretical risks, defense-in-depth when primaries are adequate, issues in unchanged code, or "consider library X").
**Patterns to follow:** Cloudflare's security-reviewer "What to Flag / What NOT to Flag" block and the bias toward signal over noise.
**Test scenarios:**
- `Test expectation: structural only (U10) — each reviewers/*.md exists, is non-empty, and REVIEWER_SHARED.md contains the JSON-contract and severity sections. No behavioral test at this unit; signal quality is validated via the U10 e2e and real-world use.`
**Verification:** A lint check (U10) asserts every roster specialist has a matching prompt file and the shared file documents the output contract.

### U6. `spawn_reviewers` fan-out engine

**Goal:** Concurrently spawn `claude -p` specialists, enforce read-only + recursion isolation + timeouts, and aggregate results and telemetry. Exposed as the `spawn_reviewers` MCP tool.
**Requirements:** R2, R3, R7, R8
**Dependencies:** U2, U4, U5, U7
**Files:** `lib/spawn.mjs`, `mcp/orchestra-server.mjs` (register tool), `tests/unit/run-unit-tests.mjs` + `tests/integration/run-integration-tests.mjs` (cases)
**Approach:** `spawnReviewers({roster, diffDir, sharedContextPath, models})` builds, per specialist, the `claude -p` argv from KTD2 (read-only tools, `--permission-mode dontAsk`, `--output-format json`, `--model`, `--fallback-model`, `--strict-mcp-config --mcp-config '{}'`, `--disallowedTools "mcp__*"`, `--append-system-prompt` = shared+specialist text). Prompt/context delivered via **stdin**. Spawn all concurrently with `node:child_process`, each wrapped in a per-task timeout (default 5 min; longer for code-quality) and an overall cap; on timeout, kill and mark that specialist errored without failing the batch. Parse each subprocess's stdout JSON envelope → hand `result` to `lib/findings.mjs`; collect `usage` + `total_cost_usd`. Inject a `runClaude` function boundary so tests can substitute a fake binary. Return `{findings[], perReviewer: [{name, status, tokens, costUsd}], totals}`.
**Execution note:** Add an integration test that drives the tool against a **mock `claude` script** (a tiny `.mjs` emitting a canned JSON envelope) before wiring the real binary.
**Patterns to follow:** Cloudflare `spawn_reviewers` (concurrency, per-task/overall timeouts, inactivity kill); reference repo's injectable-`now`/dependency-seam testing style.
**Test scenarios:**
- Two-specialist roster → two subprocesses spawned with the expected argv (assert `--strict-mcp-config`, empty `--mcp-config`, `--permission-mode dontAsk`, `--disallowedTools mcp__*`, correct `--model`).
- Mock binary returns a JSON envelope with two findings → `findings` has two normalized entries and `totals.costUsd` sums the per-reviewer `total_cost_usd`.
- One specialist exceeds its per-task timeout → it's marked `status: "timeout"`, killed, and the other specialists' findings still return.
- A specialist exits non-zero / emits unparseable stdout → marked `status: "error"`, batch still resolves.
- Recursion guard: assert no spawned argv exposes the orchestra MCP server (empty strict config).
- Overall-cap exceeded → remaining subprocesses aborted; partial findings returned.
**Verification:** Integration test with the mock binary yields aggregated findings + telemetry and demonstrates timeout/error isolation; no real tokens spent.

### U7. Findings parsing and severity model

**Goal:** Turn each specialist's raw `result` text into normalized, validated findings.
**Requirements:** R6
**Dependencies:** U5
**Files:** `lib/findings.mjs`, `tests/unit/run-unit-tests.mjs` (cases)
**Approach:** `parseFindings(resultText, reviewerName)` extracts the fenced ```json block, validates the `findings` array shape, coerces/validates `severity` to the enum (drop or downgrade unknown values), attaches `reviewer`, and tolerates a missing/empty block (→ `[]`, treated as LGTM). Export the severity enum + ordering for the coordinator's rubric.
**Patterns to follow:** Defensive parsing like reference `lib/security.mjs` (pure, returns structured result, never throws on bad input).
**Test scenarios:**
- A result with one fenced JSON block of 3 findings → 3 normalized findings tagged with the reviewer.
- A result with prose around the fenced block → only the block is parsed.
- No fenced block / empty `findings` → `[]` (LGTM), no throw.
- A finding with an invalid `severity` → dropped or downgraded per policy (assert which).
- Malformed JSON inside the block → returns `[]` and records a parse-warning rather than throwing.
- A finding missing `file`/`line` → kept with nulls (coordinator can still surface it).
**Verification:** Table-driven cases cover valid, partial, empty, and malformed specialist outputs without exceptions.

### U8. Coordinator skill: dedup, judge, rubric, render

**Goal:** The `/review` skill that orchestrates the tools and produces the single consolidated review with an approval decision.
**Requirements:** R1, R6, R10
**Dependencies:** U3, U4, U6, U7
**Files:** `skills/review/SKILL.md`, `lib/report.mjs`, `mcp/orchestra-server.mjs` (`get_diff` tool wiring), `tests/unit/run-unit-tests.mjs` (report cases)
**Approach:** `SKILL.md` frontmatter (`name: review`, trigger-focused `description`) + body procedure: (1) call `get_diff`; (2) if `trivial`, note the downgraded roster; (3) call `spawn_reviewers`; (4) **dedup** identical findings across reviewers (keep once in best-fit section), **re-categorize** mis-filed findings, apply the **reasonableness filter** (drop speculation/nitpicks; when unsure, read the source to verify); (5) apply the **approval rubric** (all-LGTM/trivial-suggestions → approved; only suggestions → approved; some warnings, no prod risk → approved_with_comments; multiple warnings → minor_issues; any critical/prod-safety → significant_concerns/block); (6) call `record_telemetry`; (7) render via `lib/report.mjs` and write the review file. `lib/report.mjs` is the pure, testable renderer: given findings + decision → consolidated markdown grouped by severity/section with a header verdict.
**Patterns to follow:** Cloudflare coordinator judge pass + approval rubric (bias toward approval); reference repo SKILL.md frontmatter rules (`name` = dir name, kebab-case, trigger-focused description).
**Test scenarios (for `lib/report.mjs`):**
- Empty findings → review renders an "approved / LGTM" verdict.
- Only suggestion-severity findings → `approved` verdict, suggestions section present.
- One warning, no critical → `approved_with_comments`.
- Three warnings → `minor_issues` verdict.
- One critical → `significant_concerns` / block verdict, critical surfaced first.
- Duplicate finding (same file+line+title from two reviewers) → rendered once.
- Findings grouped under correct severity headings in deterministic order.
**Verification:** `report.mjs` table-driven cases produce the expected verdict + section structure; SKILL.md frontmatter passes the U10 structural lint.

### U9. Telemetry

**Goal:** Record per-run token/cost/findings/duration to local JSONL without ever blocking the review.
**Requirements:** R8
**Dependencies:** U2
**Files:** `lib/telemetry.mjs`, `mcp/orchestra-server.mjs` (`record_telemetry` tool), `tests/unit/run-unit-tests.mjs` (cases)
**Approach:** `record(run)` appends one JSON line to `.orchestra/telemetry.jsonl` (configurable path) with `{ts, tier, reviewers, findingsBySeverity, tokens, costUsd, durationMs}`. Wrap all I/O so failures are swallowed (log to stderr, return `ok`); never throw into the MCP response path. `ts` is supplied by the caller/coordinator (don't rely on wall-clock inside pure helpers that tests pin).
**Patterns to follow:** Cloudflare fire-and-forget `TrackerClient` (never blocks the pipeline); reference repo hook-script "never break the session" discipline.
**Test scenarios:**
- A valid run record appends exactly one parseable JSON line.
- A second record appends a second line (append, not overwrite).
- An unwritable telemetry path → `record` still returns success and does not throw.
- Severity counts in the record match the input findings.
**Verification:** After two `record` calls against a temp path, the file has two valid JSONL lines; a read-only path produces no thrown error.

### U10. Test harness, structural/integration/e2e suites

**Goal:** A zero-token, zero-dependency test harness proving manifests, wire protocol, and behavior — plus a manual model-backed load smoke test.
**Requirements:** R9
**Dependencies:** U1–U9
**Files:** `tests/check.mjs`, `tests/lib/runner.mjs`, `tests/lib/paths.mjs`, `tests/lib/fs.mjs`, `tests/lib/mcp.mjs`, `tests/unit/run-unit-tests.mjs`, `tests/integration/run-integration-tests.mjs`, `tests/e2e/plugin-load.mjs`
**Approach:** Copy `runner.mjs` / `paths.mjs` / `fs.mjs` / `mcp.mjs` from the reference repo. **Unit:** structural (manifests valid + version-consistent; `SKILL.md` frontmatter rules; every roster specialist has a `reviewers/*.md`; `REVIEWER_SHARED.md` documents the JSON contract) + behavioral (diff/risk/findings/report/telemetry against temp dirs). **Integration:** cross-file consistency (three manifests agree; `plugin.json` MCP path exists) + a live MCP stdio round-trip (`initialize`/`tools/list`/`get_diff`/`spawn_reviewers` against the **mock `claude` binary**/`record_telemetry`). **E2E:** spawn real `claude -p --plugin-dir . --output-format stream-json --verbose --max-turns 1`, assert the `system/init` event lists `orchestra` in `init.plugins`, no `plugin_errors`, MCP registered. `tests/check.mjs` runs unit→integration (e2e excluded).
**Patterns to follow:** `/tmp/claude-code-memory/tests/*` structure and `docs/testing-strategy.md` layering.
**Test scenarios:**
- `npm test` runs unit then integration and exits non-zero on first failure.
- Integration MCP round-trip drives `spawn_reviewers` against the mock binary and asserts aggregated findings (no real tokens).
- Manifest-drift case: mismatched versions across manifests fails the integration suite.
- E2E (manual): plugin loads with MCP registered and zero plugin errors.
**Verification:** `npm test` is green from a clean checkout with no `npm install`; e2e passes when run manually with `claude` auth.

---

## Scope Boundaries

### Deferred to Follow-Up Work (plan-local sequencing)
- GitHub PR integration: post the consolidated review as a PR comment / approve / request-changes via `gh` (a `lib/vcs.mjs` + `post_review` tool).
- Re-review awareness: feed the prior review + thread resolution state back into the coordinator (Cloudflare's incremental re-review).
- `AGENTS.md` materiality reviewer and release/compliance specialists (expand the roster beyond the v1 four).
- "Break glass" override comment and prompt-injection boundary-tag sanitization (harden once VCS input is in the loop).

### Not working on (from `STRATEGY.md`)
- Reusing `ce-code-review` or other existing review skills — building our own to validate the Cloudflare pattern.
- Org-scale CI across many repos, a remote config control-plane (Workers/KV), distributed tracing, and circuit-breaker/multi-provider failback. v1 keeps only `--fallback-model` as lightweight resilience.

---

## Risks & Mitigations

- **R-A: `claude -p` JSON envelope field names drift across Claude Code versions.** Telemetry + result parsing depend on `result` / `usage` / `total_cost_usd`. _Mitigation:_ isolate envelope parsing in one function in `lib/spawn.mjs`; tolerate missing fields (cost defaults to 0, result defaults to empty → LGTM); pin the observed shape in an integration fixture.
- **R-B: Recursion / fork-bomb if isolation flags regress.** A sub-reviewer that can see `spawn_reviewers` could trigger nested fan-outs. _Mitigation:_ assert the empty `--strict-mcp-config`/`--disallowedTools mcp__*` argv in U6 tests; add `--max-turns` and an overall spawn cap as backstops.
- **R-C: Cost blow-up on large diffs.** Full-tier × four models on a huge refactor. _Mitigation:_ risk tiers, noise filtering, per-file patch sharing (no 7× duplication), `--max-budget-usd` per subprocess, and a coordinator warning when the diff is very large.
- **R-D: Specialists return unparseable output.** Free-text instead of the JSON block. _Mitigation:_ strict contract in `REVIEWER_SHARED.md`; `lib/findings.mjs` degrades to `[]` + parse-warning rather than failing the run.
- **R-E: Concurrency / zombie processes.** Spawned `claude -p` hanging. _Mitigation:_ per-task + overall timeouts with kill, inactivity detection, status-tagged partial results.

---

## Sources & Research

- `STRATEGY.md` — product grounding (target problem, approach, tracks, "not working on").
- Cloudflare, *Orchestrating AI Code Review at scale* (2026-04-20) — architecture reference: coordinator + `spawn_reviewers`, risk tiers, severity rubric, "what NOT to flag" discipline, noise filtering, JSONL streaming, telemetry, failback (the parts we defer).
- `/tmp/claude-code-memory` (v0.3.1) — Claude Code plugin conventions: manifest/marketplace schema, zero-dep JSON-RPC-over-stdio MCP server, `lib/` purity split, zero-token test harness, `plugin-load.mjs` e2e. **Load-bearing** for U1, U2, U6, U10.
- Claude Code headless docs (June 2026) — `claude -p` contract: stdin prompt (ARG_MAX avoidance), `--output-format json` (`result`/`usage`/`total_cost_usd`/`session_id`), `--agents`/`--append-system-prompt`, `--allowedTools`/`--permission-mode dontAsk`, `--model`/`--fallback-model`, `--strict-mcp-config`/`--mcp-config`, `--max-turns`/`--max-budget-usd`. **Load-bearing** for KTD2–KTD5 and U6.
