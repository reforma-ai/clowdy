# Gemini CLI

## Summary

`providers/gemini.ts` launches `gemini --acp` and shows the command `gemini`. Gemini's ACP surface is the older session shape: `modes` plus `models`, changed with `session/set_mode` and `unstable_setSessionModel`. Clowdy reads neither and never calls `session/set_mode`. Approval ids are `default`, `autoEdit`, `yolo`, and `plan`. The binary was not installed.

## Current module

```ts
launch: { kind: 'binary', args: ['--acp'] }
login: 'gemini'
```

No models, account, runnable login, permissions, or compact. Generic permissions. Protocol v1.

## Interfaces

| Surface | Exact shape | Clowdy today |
| --- | --- | --- |
| Launch | `gemini --acp` | Matches the module |
| Session result | `modes.availableModes` / `currentModeId`, `models.availableModels` / `currentModelId` | Ignored. `applyChoices` looks only at `configOptions` |
| Set mode | `setSessionMode({ sessionId, modeId })` | Not called |
| Set model | `unstable_setSessionModel({ sessionId, modelId })` | Not called |
| Mode ids | `default` (prompts), `autoEdit` (auto-approves edits), `yolo` (auto-approves tools), `plan` (read-only, when plan is enabled) | Would fit `ask` → `default`, `accept-edits` → `autoEdit`, `full` → `yolo`, with plan left out. Useless until the engine calls `session/set_mode` |
| Auth | A fetched handler throws `authRequired` when settings have no selected auth type, before the session is initialized | No `authenticate` call. The card tells the user to run `gemini`, which is the TUI, not a documented one-shot login |
| Commands | The handler calls `sendAvailableCommands` after `newSession`. The command names were not in the slice that was read | Do not set `/compact` from this |

`acpSession.ts` on `main`, fetched the same day, still has `setMode(modeId)` and `setModel(modelId)` and does not mention `configOptions`. That is the evidence that category `mode` is the wrong door. The file that builds the `modes` and `models` response was the blob `07ab16db` of `packages/cli/src/acp/acpClient.ts`, which is not proven to be today's `main`.

Thinking level is a settings `thinkingConfig`, not an ACP `thought_level` option, in the configuration doc read this pass.

## Unsupported

- `modePermissions` alone. Nothing will send `autoEdit` or `yolo`.
- A model picker that cannot be applied. Listing `models.availableModels` in `Provider.models` still leaves `applyChoices` with no category-`model` option.
- `elicitation`, `fork`, and `promptCacheTtlMs`. Not established.

## Sources

- https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md fetched 2026-12-02
- `packages/cli/src/acp/acpSession.ts` on `main`, fetched 2026-12-02
- `packages/core/src/policy/types.ts` on `main`: `ApprovalMode`
- `packages/cli/src/acp/acpClient.ts` blob `07ab16db` for the response fields and `unstable_setSessionModel`
- `apps/daemon/src/providers/gemini.ts`

## Open questions

- Whether a current release has added `configOptions` since `acpSession.ts` was fetched.
- The slash command for compact, if any.
- A non-interactive login command. The ACP page does not name one.

## Assumptions and limits

- No `gemini` binary, and no `~/.gemini`. Behavior of `--acp` on a signed-out machine was not run.
