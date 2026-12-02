# Grok

## Summary

`providers/grok.ts` launches `grok agent stdio` and declares no login, models, or permissions. The current docs describe ACP 1 with `session/set_mode`, `session/set_model`, and an `authenticate` call before `session/new`. Those are the doors Clowdy does not call. The binary was not installed, and `~/.grok` was absent.

## Current module

```ts
launch: { kind: 'binary', args: ['agent', 'stdio'] }
```

The v1 comment that Grok's `session/resume` rejects a non-empty `additionalDirectories` is why Clowdy only sends that list when the capability is advertised. That comment was not re-checked against a binary.

## Interfaces

| Surface | Exact shape | Clowdy today |
| --- | --- | --- |
| Launch | `grok agent stdio`. Flags go before `stdio`: `--model`, `--reasoning-effort` / `--effort`, `--always-approve` / `--yolo`, `--permission-mode` | Only `agent stdio` |
| Protocol | Docs say ACP v1, `loadSession: true`, prompt `embeddedContext`, MCP http and sse | v1 matches. Extra capabilities are used only when present |
| Auth | Example methods `xai.api_key` (when `XAI_API_KEY` is set) and `cached_token`. The example then calls `authenticate` with `{ methodId, _meta: { headless: true } }` before `session/new` | Never calls `authenticate`. A build that requires the call will not start a session. Not probed |
| Login | Troubleshooting says `grok login`, or `XAI_API_KEY`, or the client `authenticate` | No `login` string |
| Models | `session/set_model`. Initialize `_meta.modelState`. Session result described as `sessionId` plus modes and models | List might be readable from `_meta`. Applying it needs `session/set_model` |
| Permission mode | `--permission-mode` values `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, `plan`. `session/set_mode` is a separate method. `session/new` `_meta.yoloMode` and `_meta.autoMode` seed one session | Same ids as Claude's modes, different door. `modePermissions` writes a config option, which this page does not document. Launch flags are process-wide |
| Permissions | `session/request_permission` unless always-approve | Generic ask/full |
| Compact | Extension methods include conversation compact. Not a documented slash command | Do not set `/compact` |
| Sub-agents | Vendor updates on `_x.ai/session/update` | Ignored with other unknown updates |
| Fork | Session admin extension `x.ai/session/fork` | Not `session/fork`, and not v1 |

`session/new` `_meta` also takes `rules`, `systemPromptOverride`, and `agentProfile`. Clowdy can put static JSON on `sessionMeta`. It does not vary that per permission preset.

## Unsupported

- Copying Claude's `modePermissions` onto Grok until a handshake shows category `mode` with those ids, or the engine calls `session/set_mode`.
- `fork: true`.
- Treating initialize `_meta.modelState` as proof of a picker. The page names the field and does not give the schema.

## Sources

- https://docs.grok.com/build/cli/headless-scripting fetched 2026-12-02, including the authenticate example
- Agent mode page sourced from `xai-org/grok-build` `crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md`, fetched 2026-12-02
- `apps/daemon/src/providers/grok.ts`
- `apps/daemon/src/engine/acp/v1.ts` comment on Grok resume and additional directories

## Open questions

- Whether today's `grok agent stdio` also returns `configOptions`.
- The schema of `modelState` and of `session/set_model`.
- Whether `authenticate` is required when `~/.grok/auth.json` already exists.

## Assumptions and limits

- No `grok` binary. Docs can lag the CLI.
