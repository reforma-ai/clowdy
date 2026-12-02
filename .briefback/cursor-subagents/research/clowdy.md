# Clowdy handlers

## Summary

Cursor should stay on ACP v1. The v1 layer never advertises `_meta.subagents`, drops updates for any session id but the parent's, and only builds a child run from Claude's `_meta.claudeCode.parentToolUseId`. The v2 child machinery expects a different protocol than this CLI speaks. The workable change is a Cursor-only advertisement plus a v1 mapping of `subagent_spawned`, `subagent_state_update`, and the child session's normal updates onto the child-run events Clowdy already stores.

## What the daemon does today

`apps/daemon/src/providers/cursor/index.ts` has no `protocol` field. `registry.ts` stores that as `spec.protocol ?? 'v1'`, and `session.ts` opens v2 only when the spec says `v2`. Launch is `{ kind: 'binary', args: ['acp'] }` with programs `cursor-agent` and `agent`. `clientMeta` is `{ parameterizedModelPicker: true }`, which `V1Layer` copies onto `clientCapabilities._meta`.

`clientCapabilities()` in `v1.ts` sends file and terminal flags off, optional elicitation, optional prompt suggestions, and that `_meta`. It does not set `subagents`. An `initialize` that returns a `protocolVersion` other than 1 becomes an `invalid_request` error. Cursor returns 1, so the handshake succeeds.

The v1 notification handler keeps an update only when `params.sessionId === current` (`v1.ts`, the `session/update` callback). Anything on a child session id is discarded before the mapper.

`UpdateMapper` (`mapper.ts`) attributes an update to a child only when `_meta.claudeCode.parentToolUseId` is set, or when a later tool update refers to a call already marked as that child's. Cursor does not set that meta. A Task is therefore one tool: title `Task: …`, kind `other`, input `{ _toolName, prompt, description }`. When the call leaves `running`, there is no child to settle. The stored output is the duration object, because that is the only `rawOutput` Cursor puts on the parent call.

`cursor/task` is a client request. The SDK answers an unimplemented request with method-not-found. The probe answered `-32601` and the turn still finished. Clowdy does not need to implement `cursor/task` to unblock the agent. The request is also a poor identity source: on the enabled probe its `agentId` was not the child session id.

## Why v2 is the wrong session

`V2Layer` speaks the draft: `initialize` with `info`, `session/prompt` returning `{ messageId }`, turns as `state_update`, children as `subagent_update` plus `session_message`. Cursor answers a version-2 `initialize` with version 1 and `agentCapabilities`, which is the shape `V2Layer` already treats as "not v2" and restarts on v1 (`answeredNo` in `v2.ts`). After that restart the session is the v1 layer again, still without `_meta.subagents`.

Even if the events were forced into `Children` (`children.ts`):

- Cursor does not send `subagent_update` or `session_message`.
- `state` is the string `completed` | `failed` | `cancelled` | `disconnected`, not `{ state: "running" | "idle", stopReason }`.
- The parent link is `_meta.cursor.toolCallId`, not the id of a `session_message`.
- Child tool and text updates are ordinary `session/update`s on the child id. v2 can route those once a child is announced, but the announcement shape is the part v2 will not see.
- Spawn `capabilities` is `{}`, so `canStopAlone` would stay false. That matches the wire: there is no per-child cancel.

Claude and Codex are already v2 and already emit the official shapes. Their path should not be bent to Cursor's names.

## SDK gate

`client()` builds a `ClientApp` that registers `SessionUpdateRouter` before any `onNotification` (`dist/v1/acp.js`). The router `parse`s every `session/update` with `zSessionNotification`. `subagent_spawned` and `subagent_state_update` fail that schema. `processIncomingMessage` catches a notification handler error, logs it, and does not call later handlers. A handler registered from `V1Layer` never observes those two updates.

Child `tool_call`, `tool_call_update`, `agent_message_chunk`, and `agent_thought_chunk` are in the schema. They reach `V1Layer` and die on the session-id check, unless the layer has already learned the child id. It cannot learn that id from a spawn event the router ate.

A later handler cannot recover the dropped notification. The spawn and state updates have to be rewritten into a schema the router accepts, or read from the byte stream before `ClientApp`. Rewriting on the stdout stream, before `ndJsonStream`, keeps the SDK client:

- `subagent_spawned` → `subagent_update` with `sessionId: subagentSessionId`, `title: name`, `description: task`, `state: { state: "running" }`, and the original `_meta`.
- `subagent_state_update` `completed` → `state: { state: "idle", stopReason: "end_turn" }`.
- `cancelled` → `stopReason: "cancelled"`.
- `failed` → `stopReason: "error"`.
- `disconnected` → `stopReason: "cancelled"` (or `error` if the copy should say the client gave up). Do not leave the child `running`.

The notification's outer `sessionId` stays the parent, which is how Cursor sends them. Official `subagent_update.sessionId` is the child. v1's mapper still ignores `subagent_update` today (`default` returns `[]`), so the rewrite alone does not create a child run. `V1Layer` has to handle the translated update and, from then on, accept `session/update` whose `sessionId` is that child.

Putting only the official top-level `clientCapabilities.subagents: {}` on the initialize Clowdy sends is not enough for this CLI. The field is stripped on receipt. `clientMeta.subagents: {}` is enough, because that object is already sent as `_meta` and this CLI keeps it. Sending both is reasonable for a later CLI that stops stripping the official field. Keep it on the Cursor spec, not on every v1 agent.

## Mapping onto child runs

The runtime already turns `EngineEvent` `subagent` / `text` / `tool` into native child runs (`runs/native.ts`). Cursor can feed that:

| Wire | Engine event |
| --- | --- |
| `subagent_spawned` | `subagent` `running`. `agentId` = `subagentSessionId`. `parentToolCallId` = `_meta.cursor.toolCallId`. `name` = `name`. `description` = `task` when it is short enough for the existing brief limit. `prompt` = the parent tool's `rawInput.prompt` when that call is already known; `task` on the spawn is the same prompt in the probed case, but replay replaces it with the short description. |
| Child `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` | Same events the v1 mapper already emits, with `agentId` set to the child session id. |
| `state: "completed"` | `subagent` `done`. Summary should be the child's last assistant text. The parent `rawOutput` is only `{ durationMs, isBackground }` and is not the review. |
| `failed` | `subagent` `error`. |
| `cancelled`, `disconnected` | `subagent` `cancelled`. |

`capabilities: {}` means `stoppable` is false. `canStopAlone` stays unset. Stop one child only by `session/cancel` on the parent, which the v1 layer already sends for a run cancel.

The parent Task tool call should remain. The app already uses `parentToolCallId` to draw that call as the child card. On success the wire completes the tool after `subagent_state_update`. On cancel the wire leaves the tool `in_progress`. `TurnWriter.finish` then marks a still-running tool `error` with `The turn ended before this finished`. Emit the child `cancelled` state before that finish so the child run does not stay `running`. If the tool row is visible beside the card, decide whether to mark that tool cancelled too; the CLI will not.

## Resume, background, cancel

`session/load` replays with `replaying = true`, and v1 drops those updates on purpose ("none of it is news"). Keep that. The replay uses `replay-<turn>-<step>` tool ids and a hyphenated name (`general-purpose` versus live `generalPurpose`). Applying it would add a second child that does not match the tool id already stored. A resume does not rebuild the child's tool stream anyway.

Do not model this as v2 `waiting_background`. With the capability on, `session/prompt` itself stays open until background subagents finish or cancel gives up (10 s, then `disconnected`, source only). The v1 turn already lasts until the prompt returns. A foreground child, which is what the probe saw, completes inside that prompt: state update, then the parent tool's `completed`, then `end_turn`.

`cursor/task` can keep getting method-not-found. It still shows up after a successful child and is not required for the stream.

## What not to do

- Do not set Cursor's `protocol` to `v2` to reuse `Children`.
- Do not treat the parent tool's `rawOutput` as the subagent's report.
- Do not key the child off `cursor/task.agentId` or `subagentType`.
- Do not advertise the capability only as top-level `clientCapabilities.subagents` and expect this CLI to comply.
- Do not scrape `~/.cursor/projects/.../agent-transcripts/<session>/subagents/<id>.jsonl`. With the capability on, that filename matched `subagentSessionId` for the probe, but the ACP stream is the contract. Without the capability the filename did not match `cursor/task.agentId`.

## Checks still needed when this is built

Focused tests can fake the two custom updates and a child `tool_call` on another session id, including order (spawn, child activity, state, parent tool completion) and cancel with no terminal tool update. A real `agent acp` session should repeat the read-only child and the cancel. Not covered here: two children at once, a failed child, `isBackground: true`, and a nested child. No daemon test suite was run for this research.
