# Changelog

## 0.1.0

Initial MVP: orchestrated multi-agent code review.

- **Plugin skeleton** — `plugin.json` / `marketplace.json` / `package.json`, zero-dependency, installable from a self-published marketplace.
- **MCP server** — `mcp/orchestra-server.mjs` speaks JSON-RPC 2.0 over stdio; exposes `get_diff`, `spawn_reviewers`, and `record_telemetry`.
- **Fan-out** — `spawn_reviewers` spawns concurrent read-only `claude -p` specialists with recursion isolation and per-task timeouts.
- **Coordinator** — `/review` skill runs the dedup/judge pass and the approval rubric, rendering one consolidated review.
- **Specialists** — security, performance, code quality, documentation, each with strict "what NOT to flag" discipline.
- **Risk tiers** — trivial / lite / full gate the roster and model tier.
- **Telemetry** — per-run token/cost/findings recorded to a local JSONL, fire-and-forget.
