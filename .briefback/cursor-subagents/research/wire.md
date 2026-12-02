# Wire protocol

## Summary

Installed Cursor agent `2026.12.02-5c6ebdc` is an ACP v1 process (`agent acp`). Child sessions are a vendor extension on that version. The client must advertise them inside `_meta`. The official top-level `clientCapabilities.subagents` field is removed by this build's schema before Cursor's own check runs.

## Version

| Piece | Value |
| --- | --- |
| CLI | `agent --version` → `2026.12.02-5c6ebdc`. Binary `~/.local/bin/agent` → `~/.local/share/cursor-agent/versions/2026.12.02-5c6ebdc/cursor-agent`. |
| Bundled SDK | `@agentclientprotocol/sdk@0.14.1`. Export `WP` is `const i = 1`. |
| `initialize` result | `protocolVersion: 1`, `agentCapabilities.loadSession: true`, `promptCapabilities.image: true`, `sessionCapabilities.list: {}`. No `resume`. |
| Asked for version 2 | Same result, `protocolVersion: 1`, no JSON-RPC error. There is no v2 `info` object. |
| Clowdy SDK | `@agentclientprotocol/sdk@2.7.0`. v1 unstable `PROTOCOL_VERSION` is 1. v2 is a different entrypoint. |

`cursor` on `PATH` is a shim. With no IDE installed it tells you to run `cursor agent` or `agent`.

## Capability negotiation

Cursor's `initialize` sets subagents on only when `clientCapabilities.subagents` or `clientCapabilities._meta.subagents` is `true` or an object (`u()` in `src/acp/types.ts` of the bundle). It then adds `agentCapabilities.sessionCapabilities.subagents: {}`.

Observed on 2026-12-02, three fresh processes, temp config, no prompt:

| Client capabilities | `sessionCapabilities` in the result |
| --- | --- |
| `{ fs, terminal: false }` | `{ list: {} }` |
| same plus `subagents: {}` | `{ list: {} }` |
| same plus `_meta: { subagents: {} }` | `{ list: {}, subagents: {} }` |

The bundled client-capability object is only `_meta`, `fs` (`readTextFile`, `writeTextFile`), and `terminal`. The string `subagents` does not appear in that SDK chunk. Zod strips the unknown top-level key. `_meta` is an open record, so `_meta.subagents` survives, and Cursor's check then sees it.

Changelog claim, fetched 2026-12-02 from <https://cursor.com/docs/cli/changelog>, section v2026.09.15: clients that advertise the `subagents` capability get each subagent as a child session linked to the parent Task, with streamed text, thinking, tool calls, and a final completed, failed, or cancelled state. The prompt waits for background subagents. Cancelling the prompt stops them. Loading a saved session shows past subagents. Clients without the capability keep receiving `cursor/task`. The live probes below match that, with the extra facts that `_meta` is the advertisement this build honors, and that `cursor/task` is still sent when the capability is on.

## Without the capability

A read-only Task in a temp workspace (`hello.txt` containing `pineapple`), isolated `CURSOR_CONFIG_DIR`, 2026-12-02:

1. Parent `session/update` `tool_call`, `kind: "other"`, `status: "pending"`, title `Task: Read hello.txt contents`. `rawInput` is `{ _toolName: "task", prompt, description }`. No `subagentType`.
2. `tool_call_update` `status: "in_progress"`. Nothing else until the subagent returns.
3. `tool_call_update` `status: "completed"`, `content: null`, `rawOutput: { durationMs: 3139, isBackground: false }`.
4. JSON-RPC **request** `cursor/task` (it has an id), answered here with `-32601`. The prompt still completed. Params: `toolCallId`, `description`, `prompt`, `subagentType: "unspecified"`, `model: "default"`, `agentId`, `durationMs`.
5. Parent `agent_message_chunk` text was the word `pineapple`. That text was not in the tool result.

`session/prompt` returned `{ stopReason: "end_turn" }`. No `subagent_spawned`. No second session id.

This `rawOutput` is what the bundle's `extractToolCallOutput` builds for a successful `taskToolCall`. `extractToolCallContent` has no Task arm, so `content` stays empty. The review text never rides on the parent tool call.

## With `_meta.subagents`

Same kind of prompt, isolated config, capability advertised. Parent session `ba28408e-4b62-41b9-bd51-4a32c3c92e30`. Order observed:

1. Parent `tool_call` pending, title `Task: Read hello.txt word`, id `toolu_013QJ6A52phn6d4Bhk8R9xWx`, then `in_progress`.
2. Parent `session/update`:

```json
{
  "sessionUpdate": "subagent_spawned",
  "subagentSessionId": "95228bd5-78d9-46fa-8ac1-8b4a10e614bd",
  "name": "generalPurpose",
  "task": "<prompt text the parent gave the child>",
  "capabilities": {},
  "_meta": {
    "cursor": {
      "toolCallId": "toolu_013QJ6A52phn6d4Bhk8R9xWx",
      "agentId": "95228bd5-78d9-46fa-8ac1-8b4a10e614bd",
      "model": "default"
    }
  }
}
```

The notification's `sessionId` is the parent. `capabilities` was an empty object, so the client is not told it may cancel this child alone.

3. Further `session/update`s use `sessionId` equal to `subagentSessionId`: a `tool_call` `kind: "read"`, title updates, `in_progress`, then `completed` with `rawOutput.content` of the file, then `agent_message_chunk` `pineapple`.
4. Parent `subagent_state_update` with the same ids and `"state": "completed"`. `_meta.cursor` repeats `toolCallId`, `agentId`, `model`.
5. Parent tool `completed` with the same duration-only `rawOutput` as the no-capability path (`durationMs: 2871`, `isBackground: false`).
6. `cursor/task` request still arrived, after the state update. Its `toolCallId` matched. Its `agentId` was `051d9763-9c99-4e3a-a7c7-c95d6a0e6c30`, which is not the child session id. `subagentType` was `"unspecified"`, while `subagent_spawned.name` was `generalPurpose`.
7. Parent text: `Subagent returned: pineapple`. `session/prompt` then returned `end_turn`.

Link children with `subagentSessionId` and `_meta.cursor.toolCallId`. Ignore `cursor/task.agentId` for identity.

Clowdy's SDK 2.7.0 `zSessionUpdate.safeParse` of a `subagent_spawned` object failed (`Invalid input`). The official v1 unstable union uses `sessionUpdate: "subagent_update"` with `sessionId`, `title`, `description`, and a `state` object (`running` / `idle` / `requires_action`). It also has `session_message`. None of those names appeared on the wire.

`ClientApp` registers a session-update router before user handlers. That router calls `zSessionNotification.parse`. A throw is caught in `processIncomingMessage` for notifications, logged, and the handler chain stops. Valid child `tool_call` and `agent_message_chunk` updates parse and are passed on (`Handled.no`). The custom spawn and state updates are the ones the typed client never delivers.

## Cancel

A second prompt on the same session spawned `970c8fdd-23b1-4b77-9760-ad6d51d9d96c`. `session/cancel` on the parent was sent as soon as `subagent_spawned` arrived.

- `session/prompt` returned `{ stopReason: "cancelled" }`.
- The next child update was `subagent_state_update` with `"state": "cancelled"` and the same `_meta.cursor.toolCallId` (`toolu_01AoMinfbhhjcM14nrYnNAAT`).
- No child tool call was sent (cancel won before the read).
- The parent Task had `pending` and `in_progress` only. No terminal `tool_call_update`.

There is no child `session/cancel`. Spawn `capabilities` is `{}`.

In the bundle, prompt cancel aborts the turn and, only when subagents are enabled, aborts that turn's background runs and waits up to `W = 10000` ms (`whenAllTerminal`). On timeout it emits `state: "disconnected"` and logs `ACP subagent cancel cascade timed out`. That timeout was not hit in the probe. `disconnected` was not seen live.

## Replay

A new process, same isolated config, `session/load` of `ba28408e-...` with `_meta.subagents` set, replayed nine updates before answering. For the finished Task:

- Parent `tool_call` / `tool_call_update` completed, but `toolCallId` was `replay-0-2`, not `toolu_013QJ6A52phn6d4Bhk8R9xWx`.
- `subagent_spawned` then immediate `subagent_state_update` `completed`. `name` was `general-purpose` (hyphenated), not `generalPurpose`. `task` was the short description `Read hello.txt word`. `_meta.cursor.toolCallId` was `replay-0-2`. `agentId` stayed `95228bd5-...`.
- No child-session tool or text updates. The child's transcript was not replayed.
- The cancelled second turn was not given a spawn record (load stopped at that turn's thought).

The bundle's history path (`subagent-history.ts`) maps stored status to `completed`, `failed`, `cancelled`, or `disconnected`. Running, backgrounded, and unspecified become `disconnected` on replay. The replay id is `replay-${turnIndex}-${stepIndex}`.

## Background, from the bundle only

Not seen live (`isBackground` was false both times a child finished).

When the capability is on, `session/prompt`'s `finally` drains background completions and waits until `settledForTurn` before the prompt returns. A background subagent keeps the prompt open. Cancel during that wait uses the 10 s cascade above. The parent tool can already show `rawOutput.isBackground: true` while child updates continue. `onSessionCompleted` is skipped for a status of `background`, so a backgrounded child does not get a terminal `subagent_state_update` at the moment it is backgrounded.

Watched shells are a separate ACP behavior (changelog v2026.10.08): the prompt stays open and a `Watching:` tool call is shown. That path was not probed.

## Sources

- Live probes, 2026-12-02, temp workspace and temp `CURSOR_CONFIG_DIR`. Notes in this file are the record. Probe transcripts under `~/.cursor/projects/` for those temp directories were removed after the ids were checked.
- Bundle modules `src/acp/types.ts`, `cursor-acp-agent.ts`, `agent-session.ts`, `session-update-presenter.ts`, `tool-call-presentation.ts`, the publisher class in `7206.index.js`, and the SDK chunk in `8096.index.js`.
- Changelog: <https://cursor.com/docs/cli/changelog> (v2026.09.15 ACP, also v2026.10.08 watched shells, v2026.11.19 subagent failure text). Fetched 2026-12-02.
- Clowdy SDK types: `node_modules/@agentclientprotocol/sdk/dist/v1/unstable/schema/types.gen.d.ts` (`SubagentUpdate`, `ClientCapabilities.subagents`) and `zod.gen.js` (`zSessionUpdate`). The type comments point at <https://agentclientprotocol.com/rfds/subagents>.
