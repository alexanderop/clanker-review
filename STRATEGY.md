---
name: Orchestra
last_updated: 2026-06-16
---

# Orchestra Strategy

> Working name. A Claude Code plugin that brings Cloudflare-style orchestrated, multi-agent code review to any repo.

## Target problem

A single generic AI reviewer pointed at a diff is either a noise firehose (vague nitpicks, hallucinated bugs, "consider adding error handling" on code that already has it) or too shallow to seriously cover security, performance, code quality, and docs at once. So engineers either wait hours for a human first pass or learn to ignore the AI — the review never becomes something they trust enough to act on.

## Our approach

Mimic Cloudflare's orchestration architecture natively in Claude Code: a coordinator agent spawns several tightly-scoped specialist sub-reviewers, then dedupes, judges severity, and emits one structured review — coordinated through a custom MCP server. We win not by having a smarter single prompt, but by **splitting the review into specialists with strict "what NOT to flag" boundaries**, so coverage goes up and noise goes down at the same time.

## Who it's for

**Primary:** A Claude Code developer or small team that wants a trustworthy, multi-domain review on a diff or PR — without standing up org-scale CI or adopting a heavier framework. They're hiring Orchestra to get a fast, structured, low-noise first pass before a human looks, installed straight from the marketplace. Our own team's repos are the proving ground.

## Key metrics

- **Acted-on rate** — share of surfaced findings the developer actually fixes or acknowledges; the trust signal. Measured from plugin telemetry + thread resolution status.
- **False-positive rate** — share of findings judged wrong/speculative on review; can regress badly if prompts loosen. Measured from a small labeled set of past PRs.
- **Time to first review** — median minutes from invocation to posted review (Cloudflare's bar: ~3m39s). Measured from run telemetry.
- **Cost per review** — token spend per run, watching the P99 tail on large diffs. Measured from Claude API usage.
- **Coverage on our repos** — share of the team's PRs Orchestra reviews; the "is it actually a real tool we use" check. Measured from CI/run logs.

## Tracks

### Orchestration core

The coordinator that spawns specialists, the dedup/judge pass, the severity rubric (critical/warning/suggestion) and approve/block decision, risk tiers (trivial/lite/full) so a typo fix doesn't summon seven agents, plus the resilience and cost controls (model tiering, failback, retry).

_Why it serves the approach:_ The orchestration *is* the bet — it's what makes specialist coverage without noise possible, and the whole reason we're not using one big prompt.

### Specialist reviewers & prompt discipline

The agent roster (security, performance, code quality, documentation, AGENTS.md, release) with tightly-scoped prompts, a shared rules file, and explicit "what to flag / what NOT to flag" sections.

_Why it serves the approach:_ Telling each agent what to ignore is where signal-over-noise actually comes from — it's what earns developer trust and the acted-on rate.

### MCP server & plugin packaging

The custom MCP server that coordinates sessions and posts a single structured review, diff filtering (strip lock files, vendored, generated), the local invocation surface, and marketplace-ready packaging.

_Why it serves the approach:_ The pattern only matters if anyone can install it and get a real review out the other end — this is what makes it a shippable plugin rather than a script.

## Not working on

- Reusing compound-engineering's `ce-code-review` or other existing review skills — we're building our own to control the architecture and validate the Cloudflare pattern.
- Org-scale CI across thousands of repos, GitLab integration, or a full control-plane (remote config Worker, distributed tracing) — defer until the core proves out on our own repos.

## Marketing

**One-liner:** Cloudflare's orchestrated AI code review, as a Claude Code plugin you can install in one line.
