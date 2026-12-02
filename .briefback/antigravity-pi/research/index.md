# Antigravity and Pi in Clowdy

Snapshot: 2026-12-02. Question: can Clowdy run Google Antigravity and Pi, and what would a first-class integration require? This is research only.

## Summary

- Neither agent is in `PROVIDERS` at Clowdy revision `3349397a0`. The registry accepts custom ACP processes, but neither has been exercised through it here. Pi already has a first-class integration task, `CLO-431`.
- Antigravity CLI has a **first-party ACP v1 server**: `agy acp`. Google documents sign-in, permissions, model and thinking selectors, cancellation and session recovery. This makes it a plausible fit for Clowdy's existing v1 engine; actual interoperability and feature coverage remain untested. Google's documentation limits third-party models to named editor clients, so don't assume the same models appear in Clowdy.
- Pi is an extensible coding-agent harness with its own RPC and SDK, rather than a model provider. Community ACP adapters can bridge it to Clowdy; their behavior and maintenance vary. The `svkozak/pi-acp` adapter documents streaming and session load but does not pass session MCP servers through to Pi. No adapter was tested here; permissions must be verified before describing a preset as enforced.
- Both deserve first-class provider investigations. Start by testing Antigravity's own ACP server and evaluating a pinned Pi adapter against Clowdy's actual contract; don't promise native subagent mapping, login, or all features merely because a process starts.

## Pages

- [Antigravity](antigravity.md): launch, account, features and Clowdy implications.
- [Pi](pi.md): integration routes, adapter limitations and safety questions.

## Important Clowdy files

- `apps/daemon/src/providers/builtin.ts` registers built-ins; `providers/types.ts` holds provider-owned optional account, models, permission and Git text capabilities.
- `apps/daemon/src/engine/acp/catalog.ts` defines `AgentSpec` and user-added ACP commands; `registry.ts` resolves them and gives custom agents v1 and generic permissions.
- `apps/daemon/src/engine/acp/v1.ts` initializes sessions and passes MCP configuration; actual compatibility requires a live run.

## Limits

Read official documentation and upstream adapter documentation, not a complete source audit. On the login shell PATH, `agy`, `antigravity`, `pi` and `pi-acp` were absent; no CLI was installed, authenticated, or run. No model calls, ACP handshakes, actual permission requests, subagent sessions, Windows or remote Linux flow were checked. Documentation can change; verify versions and behavior during implementation.
