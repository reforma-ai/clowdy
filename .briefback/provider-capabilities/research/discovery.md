# What the daemon already learns

## Summary

A declared `AgentSpec` flag is not the same thing as a capability the agent advertised. The v1 session path, which is every agent except Claude Code and Codex, already uses several fields from `initialize` and `session/new`. Models in the picker, permission presets, compact, fork, cache time, and account reads do not.

## How a v1 session starts

`AcpSession` in `apps/daemon/src/engine/acp/session.ts` speaks v1 unless `AgentSpec.protocol` is `v2`. The six spec-only agents and Cursor leave `protocol` unset, so they stay on `apps/daemon/src/engine/acp/v1.ts`.

That layer imports `@agentclientprotocol/sdk/unstable`, which in this tree is SDK `2.7.0` and protocol version 1. The same SDK object lists `session/set_mode`, `session/set_config_option`, and `session/fork`. The v1 layer calls `session/set_config_option` only.

`initialize` client capabilities are `clientCapabilities()` in `v1.ts`: filesystem and terminal off, prompt suggestions only when the setting is on, elicitation only when `AgentSpec.elicitation` is set, and `_meta` only when `clientMeta` is set. Cursor sets `clientMeta.parameterizedModelPicker`. The six set none of these.

The layer never calls `authenticate`. A search of `apps/daemon/src/engine/acp` finds no `authenticate(` call.

## Already taken from the agent

| Advertised fact | Where it is used | Needs a provider field? |
| --- | --- | --- |
| `promptCapabilities.image` | Image parts on the next prompt | No |
| `sessionCapabilities.systemPrompt` | System prompt on `session/new` | No |
| `sessionCapabilities.additionalDirectories` | Extra folders. Omitted when absent, because Grok's resume rejects a non-empty list (`v1.ts`) | No |
| `sessionCapabilities.resume`, else `loadSession` | Continue a stored session | No |
| `sessionCapabilities.title` | Client may call `session/set_title` | No. Accepting an agent title still needs the chat-title setting. `sessionTitle` in `apps/daemon/src/runs/titles.ts` returns nothing when the agent has no `chatTitle` setting |
| Select option category `model` | `applyChoices` sets the chat's model by value or name | The picker list is separate. Without `Provider.models`, `ModelCatalog` answers unavailable |
| Select option category `thought_level` | `applyChoices` sets the chat's effort, after the model | The effort menu comes from the catalog's `efforts`, not from this live option |
| Select option category `mode` | `applyChoices` sets `PermissionPlan.mode` | Only if the provider's `permissions` names a value the option actually offers. Otherwise the generic pair does not send a mode |
| `session/request_permission` | Generic `ask` shows a card. Generic `full` picks the allow option | No |
| `usage_update` and prompt `usage` | `UpdateMapper` in `mapper.ts` | No |
| `prompt_suggestions_update` | Shown when the registry's prompt-suggestions switch is on | The switch is injected for every agent that does not declare it |

`session.modes` on the `session/new` result is stored by `bun run probe` and ignored by the session. `models` on that result is ignored. `available_commands_update` is ignored. Compact is a prompt string from `AgentSpec.compact`, sent by `chat.compact` as an ordinary turn.

## Declared, or it does not happen

| Field or method | If absent |
| --- | --- |
| `Provider.models` | Picker has no list. A stored model can still be applied when a category-`model` option exists |
| `Provider.read` / `Provider.login` | No account, no usage bars, no in-app sign-in. `AgentSpec.login` is only the command string on the card |
| `Provider.permissions` | Generic `ask` and `full`, default `full`. No mode id is sent |
| `compact` | No compact action |
| `fork` | No Fork or Edit. On v1, `AcpSession.fork` refuses before any request: v1 "has no fork". `canFork` is the spec flag alone, so a v1 flag would offer the action and then fail |
| `promptCacheTtlMs` | The client says nothing about a cache |
| `elicitation` | Form requests are not advertised. The handler only accepts a schema whose `clowdy_answer.description` is a JSON string for `ask_user` (`session.ts`). A vendor form with its own properties throws `invalid question request` |
| `protocol: 'v2'` | No v2 child-session or background state. Not negotiated from the handshake |
| `wakesOnBackgroundEnd` | Meaningful on v2 only |

## Fork is not a flag on these agents

v2 fork (`apps/daemon/src/engine/acp/v2.ts`) calls `session/fork` and sends `_meta.jetbrains.air.fork` with `{ version: 1, messageId }`. That is how Claude Code and Codex cut at a message. An agent that forks the whole session, or that implements `unstable_forkSession` instead of `session/fork`, does not satisfy that call. Do not set `fork: true` on Cursor or the six until a probe shows a message-scoped fork on the method Clowdy sends.

## Relevant files

- `apps/daemon/src/engine/acp/v1.ts` — `clientCapabilities`, `applyChoices`, resume and load
- `apps/daemon/src/engine/acp/conversation.ts` — category names
- `apps/daemon/src/engine/acp/session.ts` — v1 fork refusal, elicitation shape, `offerTitle`
- `apps/daemon/src/runs/titles.ts` — `sessionTitle`
- `apps/daemon/src/providers/models.ts` — `ModelCatalog`
- `apps/daemon/src/providers/permissions.ts` — generic pair and `modePermissions`
- `node_modules/@agentclientprotocol/sdk/package.json` — `2.7.0`; `./unstable` is v1
