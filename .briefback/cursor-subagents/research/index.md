# Cursor ACP subagents

Research snapshot: 2026-12-02. Question: what does the installed Cursor CLI actually do when an ACP client asks for subagents, why did a Task call in `cht_01M8P2WTXKTXE4MK4Q85BFYC6H` sit as a running tool with no child, and what can Clowdy change without leaving ACP v1.

Cursor CLI `2026.12.02-5c6ebdc` speaks ACP protocol version 1. It opens a child session for a Task only when `initialize` carries `clientCapabilities._meta.subagents` as `true` or an object. At the time of this investigation Clowdy's Cursor provider did not send that, so a Task stayed one parent tool call of kind `other` until the subagent finished. The stored review result was `{"durationMs":707537,"isBackground":false}`, and the next stream item was about 12 minutes later. The call eventually completed, but the reason for the delay is unknown. No child run was stored.

The child-session events are not ACP v2 and not the `subagent_update` variant in Clowdy's SDK 2.7.0. They are `session/update` values `subagent_spawned` and `subagent_state_update`, plus ordinary tool and text updates on the child session id. SDK 2.7.0 rejects the two custom variants, and the v1 layer drops every update whose session id is not the parent. Both have to change. Switching Cursor onto the v2 layer does not fit this CLI.

## Topic pages

- [Wire protocol](wire.md) — version, capability negotiation, event shapes, cancel, replay, background
- [Clowdy handlers](clowdy.md) — why v1 and v2 miss these events, and the change that fits
- [The reported stall](stall.md) — the chat, the stored Task, and the limits of that evidence

## Important files

- `apps/daemon/src/providers/cursor/index.ts` — Cursor spec. Launch is `agent acp` / `cursor-agent acp`. No `protocol` field. `registry.ts` defaults that to v1 (`spec.protocol ?? 'v1'`). `clientMeta` is only `{ parameterizedModelPicker: true }`.
- `apps/daemon/src/engine/acp/v1.ts` — `clientCapabilities()` and the `sessionId === current` filter.
- `apps/daemon/src/engine/acp/mapper.ts` — v1 children exist only when an update carries `_meta.claudeCode.parentToolUseId`. A plain Task stays a tool.
- `apps/daemon/src/engine/acp/v2.ts` and `children.ts` — official v2 child sessions (`subagent_update`, `session_message`, object `state`). Cursor does not send these.
- Installed CLI: `~/.local/share/cursor-agent/versions/2026.12.02-5c6ebdc/` (bundled `@agentclientprotocol/sdk@0.14.1`, `PROTOCOL_VERSION` 1).
- Clowdy dependency: `@agentclientprotocol/sdk` 2.7.0, import `@agentclientprotocol/sdk/unstable` (v1 unstable).

## Open questions

- Two Tasks at once were not probed. The CLI keys each child by its own agent id and `_meta.cursor.toolCallId`, so association can be per call, but that was not seen live.
- A child that fails, a child with `isBackground: true`, and a child started by another child were not probed. The timeout and background wait are from the CLI source only.
- Why `cursor/task`'s `agentId` differed from `subagentSessionId` on the probed run is unknown. Do not join on that field.
- A Cursor build whose schema keeps top-level `clientCapabilities.subagents` was not available. This build strips it.
- The SDK drop of `subagent_spawned` was checked with `zSessionUpdate.safeParse` and by reading `ClientApp`'s router. It was not run through a Clowdy daemon session.

## Assumptions and limits

- Probes were raw NDJSON to `agent acp` in a temp directory with `CURSOR_CONFIG_DIR` set to a temp directory. They were not Clowdy runs. No test suite was run. No live Clowdy session was stopped or attached.
- One child was allowed to finish, one was cancelled, and that finished session was loaded again. The historical chat was read from the daemon database and `clowdy chat read`. Its ACP packets were not captured.
- `cursor --version` on this machine reports that no Cursor IDE is installed. The agent binary is `agent` / `cursor-agent`.
- Notes describe branch `clowdy/dev` in this worktree. No git command was used, and no production file was edited.
