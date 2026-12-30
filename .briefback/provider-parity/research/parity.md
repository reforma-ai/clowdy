# Feature parity

## Summary

The `Provider` interface and `AgentSpec` already express models, usage, sign-in, permissions, settings, prompt-cache TTL, compaction, fork, elicitation, sub-agent switches, effort (through ACP `thought_level`), and modes (through ACP `mode` or the generic answer). Claude Code and Codex fill most of those fields. Cursor fills accounts, models, isolation, the model-picker meta, and git text, and uses the generic permission pair. The other six fill launch and, for four of them, a login string nobody runs.

Where a cell is empty, this page says what evidence exists that the protocol or the program could do more. "Unknown" means this research did not find it in Clowdy's code or in the notes that were checked against that code. Vendor docs and live CLIs were not opened.

## Evidence levels

- **Code.** The module or the engine implements it.
- **Comment.** A comment in the current tree states a vendor or adapter fact. Not re-run.
- **Older note.** A `.briefback` page states it. Pins and dates may have moved. Checked only where the current spec still matches the claim.
- **Unknown.** No source in this pass.

## Where the protocol already has a door

These do not need a new engine concept. A provider sets a field or a method.

| Door | Who uses it | Everyone else |
| --- | --- | --- |
| `models()` | Claude (`claude -p` control request `list_models`), Codex (`model/list` on app-server), Cursor (`cursor/list_available_models` over ACP, else `--list-models`) | No method. The picker can still send a stored model through `applyChoices` if the session advertises a `model` option. Whether OpenCode, Gemini, Copilot, Grok, omp, or Hermes advertise that option is **unknown**. `bun run probe` prints options and was not run |
| `read` / `login` | Claude CLI status and `claude -p` usage. Codex `account/read` and `account/rateLimits/read`. Cursor files, keychain, dashboard | **Unknown** whether their CLIs print status or a URL. OpenCode, Gemini, omp, and Hermes already have `AgentSpec.login` text, so the card can show a command once they are visible. Runnable login needs `Provider.login.args` and output `parseSignInOutput` understands. That fit is **unknown** |
| `permissions` | Claude and Codex map the four presets onto ACP `mode` ids documented in the module comments as the pinned adapters' modes (checked 2026-11-22 in the permission-modes plan, not re-probed here) | Generic `ask` / `full`. Native modes are a `permissions` member once a probe shows a `mode` option. **Unknown** for the six. Cursor has account and models code and no `permissions` member. Whether Cursor's ACP session offers `mode` is **unknown** here. The permission-modes plan left Cursor on the generic pair on purpose |
| Settings (`memory`, sub-agents, chat title, artifacts, long context) | Claude and Codex declare the ones their env or config accept | An empty settings list means Clowdy has no switch. It does not mean the program lacks the feature. **Unknown** for the six and for Cursor beyond commit messages |
| `promptCacheTtlMs` | Claude 1 hour, Codex 30 minutes. Comments say those are the owner's figures of 2026-11-28, not a measurement in this pass | Field absent. Desktop then says nothing about the cache (`ConversationView`). Vendor numbers are **unknown** |
| `compact` | Claude and Codex `'/compact'`. `canCompact` is set when the string is present | **Unknown** whether the others accept a slash command or an ACP method. There is no standard compact method in the engine; it is a prompt string |
| `fork` | Claude and Codex set `fork: true`. v2 layer sends `session/fork` plus `_meta.jetbrains.air.fork`. Catalog comment: both pinned adapters read that extension; the method itself is unstable | Cursor and the six leave it unset, so the app offers neither Fork nor Edit. Older note (2026-11-20, adapter pins `claude-agent-acp@0.107.0` and `codex-acp@2.8.0`) said Cursor and Grok declare no fork in another project's flags, and OpenCode, omp, and Hermes were tip-only there. That is **another codebase's declaration**, not a probe of the programs Clowdy launches. Treat as unverified for today's binaries. Claude's pin in this tree is `0.109.0` |
| Prompt suggestions | Engine advertises the ACP experimental capability when the switch is on (`v1.ts`, `v2.ts`). Claude also sets `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION`. Daemon guide: Claude's pin has the capability; Codex `2.8.0` (and 2.12.1 when that guide was written) gates prediction on AIR, which Clowdy does not advertise, so those Codex versions offer none | For Cursor and the six, advertising the capability is implemented. Whether they emit `prompt_suggestions_update` is **unknown** |
| Effort | `applyChoices` sets a `thought_level` option whose choice matches the effort string, after the model is set. Cursor's `clientMeta.parameterizedModelPicker` is what the spec comment says Cursor needs before it lists effort | Works for any agent that returns those options. **Unknown** who among the six does |
| Sub-agents | v2: `children.ts` for any v2 agent. Claude can disable tools `Agent`, `Task`, `ListAgents`. Codex can set `agents.enabled` and `features.multi_agent_v2` to false. The guide says those keys were not run against a live adapter yet | v1 agents do not get `children.ts`. A v1 sub-agent is visible only if updates carry `_meta.claudeCode.parentToolUseId`, which is Claude's adapter shape. Cursor is v1. Its sub-agent behavior is the CLO-349 area and was not investigated |
| Background wake | `wakesOnBackgroundEnd` is meaningful on v2. Codex sets it. Claude leaves it unset and reports itself (comment and `acp-layers.test.ts`) | On v1 the flag does nothing useful: the guide says background snapshots of that kind are a v2 `state_update`. **Unknown** whether any v1 program reports background work another way |
| Elicitation | `elicitation: true` on Claude and Codex. The engine forwards MCP forms when the spec says the adapter was verified | **Unknown** for the others. A custom agent can set the flag in JSON after a check |
| `taskTools: 'mcp'` | No built-in sets it. The guide says to set it only after the shell route fails | **Unknown** which of the nine fail the shell route. Research note cited by the guide: [archived real-agents.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/task-cli/research/real-agents.md) (not re-read here) |

## Git text

Code, not a protocol feature. ACP sessions are not used.

- Codex and Claude have recipes in `generate.ts` (commit subject, no tools).
- Cursor has `generateWithCursor` (commit subject and pull-request JSON).
- Pull-request bodies: Codex may run git inside a read-only `exec`. Claude and Cursor receive a diff the daemon built. Other ids throw `unsupported`.
- Whether OpenCode or the others have a print mode that could take the same job is **unknown**. The runner is not ACP, so "the protocol supports it" does not apply. A recipe would be new policy after someone measures a command.

Fixture drift: `FORKABLE_ENGINES` in `fixtureTransport.ts` is only `claude`, while Codex's spec has `fork: true`. The real app follows the daemon's `canFork` on stream items. Fixtures under-offer Codex fork and edit.

## What is already at parity and should stay shared

- Permission cards and preset names (`PERMISSION_PRESET_NAMES`). Descriptions come from the provider.
- Compact button visibility (`canCompact`).
- Idle prompt-cache copy (`promptCacheTtlMs`).
- Model and effort application (`applyChoices`), including a missing option left to the agent.
- Sign-in process control (`LoginSessions`) once `Provider.login` exists.
- Usage bars, as long as window ids follow the convention in `providerView.ts` (`session` / `weekly` / `<agentId>:…` for plan meters, other `:` ids for one model, `on-demand` for spend). A new reader that invents another id shape will be mis-bucketed. That convention is glue, and it is the contract a new `read` must meet.

## Relevant files

- Provider modules in [inventory.md](inventory.md)
- `apps/daemon/src/engine/acp/conversation.ts` — `applyChoices`
- `apps/daemon/src/engine/acp/v2.ts` — fork meta and prompt suggestions
- `apps/daemon/src/providers/generate.ts`, `prDescription.ts`
- `apps/desktop/src/renderer/features/chats/ConversationView.tsx` — cache TTL
- `apps/desktop/src/renderer/features/chats/chatProvider.ts` — `canCompactChat`

## Open questions

- ACP option lists for the six binaries and for Cursor (`mode`, `model`, `thought_level`, `sessionCapabilities.fork`). One `bun run probe <id>` per installed agent answers this. Not run.
- Login output shape for `opencode auth login`, `gemini`, `omp login`, `hermes login`.
- Codex fork against the pinned adapter. Spec comment says unchecked at the time it was enabled.
- Prompt-cache durations besides the two declared numbers.

## Assumptions and limits

- The 2026-11-18 account research described a Clowdy that did not yet run vendor login. This tree does, for Claude, Codex, and Cursor. That note is background, not the current map.
- The 2026-11-20 message-actions note is the source for "other agents have no fork in BB's table". It is not evidence about today's OpenCode binary.
- No Windows-only Cursor credential path was executed. `cursorConfigDirs` has a `win32` branch in source. Isolation is `platforms: ['darwin']` only, and the spec comment says Windows and Linux keep the person's folder until someone runs it.
