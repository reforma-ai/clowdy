# Provider-specific code outside provider modules

## Summary

Production branches that change behavior by vendor id are few. The leaks that will hurt at 40 providers are closed lists and vendor-shaped fields in shared types. Test files that only pick Claude or Codex as a sample agent are listed at the end and are not policy.

Labels: **protocol** (shared ACP or engine behavior, same for every agent), **policy** (a vendor's launch, env, tools, models, login, usage, permissions, recipes, or UI), **glue** (a shared helper with a small justified hook), **unclear**.

## Launch and settings

| Path | Symbol | What it special-cases | Label |
| --- | --- | --- | --- |
| `apps/daemon/src/engine/acp/catalog.ts` | `SettingEffect.disallowedTools`, `allowedTools` | Claude adapter reads these from `_meta.claudeCode.options` | policy |
| `apps/daemon/src/engine/acp/catalog.ts` | `SettingEffect.codexConfig` | Folded into `CODEX_CONFIG` for Codex's adapter | policy |
| `apps/daemon/src/engine/acp/catalog.ts` | `chatTitleSetting`, `commitMessageSetting` | Shared setting factories. The id is generic. Which agents include them is the module's choice | glue |
| `apps/daemon/src/engine/acp/registry.ts` | `appliedSettings`, `codexConfigEnv`, `withToolRules` | Merges effects, writes `CODEX_CONFIG`, and nests tool rules under `sessionMeta.claudeCode` even when the spec had no such key | policy |
| `apps/daemon/src/engine/acp/registry.ts` | `settingsFor`, `PROMPT_SUGGESTIONS_SETTING` | Adds Suggest next messages to every agent that did not declare it, including custom agents | glue |
| `apps/daemon/src/engine/acp/registry.ts` | `effectiveOverride`, `setSharedSetting` | A stored shared `subagents` or `promptSuggestions` overwrites that setting on every agent that has the id. Today that is Claude and Codex for sub-agents, and every agent for suggestions | glue |
| `apps/daemon/src/engine/acp/registry.ts` | `isolation` | Generic: make a directory and set the spec's env var, on the spec's platforms. Only Cursor sets `isolation` | glue |
| `apps/daemon/src/engine/acp/registry.ts` | `build` package branch | `bun x --bun <package>` and `pathEnv`. Used by Claude and Codex. Any future package adapter gets it with no id check | protocol |
| `apps/daemon/src/process/env.ts` | `NEVER_INHERITED` | Drops `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_AGENT_SDK_*` from every child, plus `CLOWDY_*`, `ELECTRON_*`, `NODE_OPTIONS` | policy |
| `apps/daemon/src/engine/acp/discovery.ts` | `installDirs` | Search path includes `~/.claude/local` for every program lookup | policy |
| `apps/daemon/src/config.ts` | `engineCaps` | Named caps for `claude` (6), `codex` (4), `fake` (1000). `defaultEngineCap` (4) covers Cursor, the other six, and custom agents | policy |
| `apps/daemon/src/runs/limits.ts` | `NAMES`, `engineName` | Display names for claude, codex, cursor, opencode, gemini, and fake. Copilot, Grok, omp, Hermes, and custom ids fall through to the raw id | policy |

`withToolRules` is the sharp edge. A future provider that puts tool names in `SettingEffect.disallowedTools` would have them written under `claudeCode`, which only Claude's adapter reads. Codex settings use `codexConfig` and never that path. The person's `override.env` is applied after both, so a hand-set `CODEX_CONFIG` replaces the merged object. `acp-registry.test.ts` locks that merge.

## Session, protocol, sub-agents

| Path | Symbol | What it special-cases | Label |
| --- | --- | --- | --- |
| `apps/daemon/src/engine/acp/session.ts` | protocol choice | `v2` when `agent.protocol === 'v2'` and the launch key was not downgraded, else `v1` | protocol |
| `apps/daemon/src/engine/acp/v1.ts`, `v2.ts` | `clientMeta` | Passed through as initialize `_meta`. Only Cursor sets `parameterizedModelPicker` | glue |
| `apps/daemon/src/engine/acp/conversation.ts` | `applyChoices`, `effortChoice` | Sets `model`, `thought_level`, and `mode` from options the agent advertised. Effort is matched by value, so Claude's `effort`, Codex's `reasoning_effort`, and Cursor's per-model levels share one function | protocol |
| `apps/daemon/src/engine/acp/v2.ts` | fork request | `session/fork` with `_meta.jetbrains.air.fork`. Runs only when `AgentRegistry.canFork` is true (`AgentSpec.fork`). Set on Claude and Codex | glue |
| `apps/daemon/src/engine/acp/mapper-core.ts` | `Tools.nameOf` | Prefers `_meta.claudeCode.toolName`. Compaction is that name or the title `Compact conversation` | glue |
| `apps/daemon/src/engine/acp/mapper.ts` | parent id | v1 sub-agent stamp `_meta.claudeCode.parentToolUseId` | glue |
| `apps/daemon/src/engine/acp/mapper-v2.ts` | parent id | Same stamp on v2 updates, then `children.ts` | glue |
| `apps/daemon/src/engine/acp/children.ts` | `Children` | v2 sub-agents as their own sessions. Entered only by the v2 layer, so Claude and Codex today | protocol |
| `apps/daemon/src/engine/acp/mapper-core.ts` | `Gauges.rateLimit` | Reads `_meta['_claude/rateLimit']` only. Comment: no other agent reports quotas on the update | policy |
| `apps/daemon/src/engine/acp/permission.ts` | tool name | ACP `name`, else Claude's `_meta.claudeCode.toolName`, else title | glue |
| `apps/daemon/src/runs/run-tools.ts` | `CURSOR_QUESTION_TOOL` | The string `MCP: tool`. `isQuestionTool` treats it as `ask_user` | policy |
| `apps/daemon/src/runs/driver.ts` | tool case | Drops question-tool events so they do not become stream cards. Comment names Cursor | policy |
| `apps/daemon/src/runs/driver.ts`, `prompts.ts`, `engine/types.ts` | `wakesOnBackgroundEnd` | Runtime sends a note when background work ends. The flag is on the spec. Only Codex sets it | protocol |

Cursor-specific sub-agent handling, for the map only: there is no Cursor sub-agent module. Cursor's spec leaves `protocol` unset, so sessions use the v1 layer. v1 attributes a child only when an update carries Claude's `parentToolUseId` stamp. `children.ts` does not run for Cursor. The Cursor-specific turn handling that sits next to that path is `CURSOR_QUESTION_TOOL` plus the `isQuestionTool` skip in `RunDriver`. CLO-349 was not traced past that.

`NEVER_INHERITED` and the question-tool title are the two shared behaviors that can change a non-Claude, non-Cursor agent: a custom agent whose tool title is `MCP: tool` is treated as a question, and any child loses the Claude Code entrypoint variables.

## Accounts, models, git text

| Path | Symbol | What it special-cases | Label |
| --- | --- | --- | --- |
| `apps/daemon/src/providers/generate.ts` | `RECIPES`, `TextGeneration.run` | `codex` and `claude` recipes. `agentId === 'cursor'` calls `generateWithCursor`. Any other id fails | policy |
| `apps/daemon/src/providers/cursor/generate.ts` | `generateWithCursor` | Cursor's own print mode, sandbox, and a private config dir. Called from the two shared runners | policy (already in the module; the branch that calls it is not) |
| `apps/daemon/src/providers/prDescription.ts` | `PullRequestDescriptions.generate` | Allows only `codex`, `claude`, `cursor`. Codex runs `exec` in the repo and reads `config.toml` (`modelOptions`). Claude and Cursor get a pre-built diff. `too_large` is thrown only on the Cursor comparison path | policy |
| `apps/daemon/src/git/message.ts` | `CommitMessages.#selectedProvider` | First id in `COMMIT_MESSAGE_PROVIDERS` whose `commitMessage` setting is on | policy |
| `apps/daemon/src/git/createPullRequest.ts` | provider pick, error text | Same list. `configuration` is worded as a Codex config error. `too_large` is worded as Cursor | policy |
| `packages/protocol/src/agents.ts` | `COMMIT_MESSAGE_PROVIDERS`, `commitMessageAgent` | `['codex', 'claude', 'cursor']`. Comment: Codex stays first so older profiles that enabled both keep Codex | policy |
| `packages/protocol/src/commands.ts` | `agents.setCommitMessageProvider` | `provider` is `z.enum(COMMIT_MESSAGE_PROVIDERS)` | policy |
| `apps/daemon/src/engine/acp/registry.ts` | `setCommitMessageProvider` | Writes the boolean on each of those three ids that actually have the setting | policy |
| `apps/daemon/src/providers/login.ts` | `parseSignInOutput` | One scraper for every login: last URL that is not loopback, a code shaped like `XXXX-XXXX`. No per-vendor grammar | glue |
| `apps/daemon/src/providers/service.ts` | `decorate` | Adds `canSignIn`, `signIn`, and `usage` only when the provider has `read` or `login` and status is `ready` | protocol |

## Desktop and fixtures

| Path | Symbol | What it special-cases | Label |
| --- | --- | --- | --- |
| `apps/desktop/src/renderer/features/settings/providers/providerView.ts` | `PROVIDER_IDS`, `providerAgents` | Cards, in order, for `claude`, `codex`, `cursor` only. Comment: other agents the daemon knows are not shown yet | policy |
| same file | `isScopedWindow`, `isSpendWindow` | A window id containing `:` is a model limit unless it starts with the agent id (`codex:primary`). `on-demand` is spend, not quota. The comment names Claude, Codex, and Cursor; the check itself is the id shape | glue |
| `apps/desktop/.../providers/ProviderIcon.tsx` | `MARKS` | Logos for claude, codex (OpenAI mark), cursor. Anyone else is a ring | policy |
| `apps/desktop/.../agents/AgentMark.tsx` | `AgentMark` | Brand mark only when the engine is in `PROVIDER_IDS`. Other engines, including a custom agent and the six spec-only providers, get a speech bubble | policy |
| `apps/desktop/.../chats/useModelChoice.ts` | `usable` | Composer picker is `providerAgents` filtered to enabled and ready | policy |
| `apps/desktop/.../chats/chatProvider.ts` | `handoffAgents` | Handoff targets are the same three-card list | policy |
| `apps/desktop/.../settings/NewChatChoices.tsx` | `providerAgents` | Project and Chat default-agent choices use the same list | policy |
| `apps/desktop/.../shell/UsageStatus.tsx` | `providerAgents` | Header usage chip reads only those three | policy |
| `apps/desktop/.../settings/SourceControlPage.tsx` | `PROVIDER_NAMES` | Labels for the three commit-message providers | policy |
| `apps/desktop/.../providers/ProviderCard.tsx` | settings filter | Hides `commitMessage`, `subagents`, and `promptSuggestions` on the card. Those switches live on Source Control, Delegation, and Chat | glue |
| `apps/desktop/.../chats/ConversationView.tsx` | prompt cache | Reads `AgentInfo.promptCacheTtlMs` for the run's engine. No id check | protocol |
| `apps/desktop/.../chats/chatProvider.ts` | `canCompactChat` | Reads `AgentInfo.canCompact`. No id check | protocol |
| `apps/desktop/src/renderer/daemon/fixtureTransport.ts` | `FORKABLE_ENGINES` | Fixture fork and edit only for `claude`. Daemon `canFork` is also true for Codex | policy (fixture drift) |
| same file | `chat.compact` | Fixture refuses compact unless the engine is `claude` or `codex` | policy (fixture; matches today's specs) |

`Open in editor` and `id: 'cursor'` in the desktop main process are the Cursor editor app, not the Cursor agent. Left out of this map.

## Skills

| Path | Symbol | What it special-cases | Label |
| --- | --- | --- | --- |
| `packages/protocol/src/skills.ts` | `SkillEngine` | `'claude' \| 'codex'` | policy |
| `apps/daemon/src/skills/catalog.ts` | `ENGINES` | System skills are listed for those two | policy |
| `apps/daemon/src/skills/service.ts` | `PROJECT_ROOTS` | `.claude/skills` is Claude's, `.agents/skills` is Codex's | policy |
| `apps/daemon/src/skills/briefback.ts` | expected roots | Installs briefback into `~/.claude/skills` and `~/.agents/skills` | policy |

The daemon guide says engines find user and project skills themselves. The catalog's engine tags are Clowdy's description of who reads which folder. A third vendor's skill directory is not represented.

## Custom agents

Declared in `CustomAgent` (`catalog.ts`) and stored in `agents.json`. `agent.add` is `apps/daemon/src/commands/agents.ts`. The desktop has no caller of `agent.add` outside `fixtureTransport.ts`.

`AgentRegistry.build` for `entry.custom`: command and args from the file, env from the file plus overrides, empty scrub, `protocol: 'v1'`, prompt-suggestions flag, elicitation only if the JSON says so, generic permission plan. No `sessionMeta`, no isolation, no `clientMeta`, no compact, no fork, no prompt-cache TTL, no models method (there is no `Provider` for them).

Shared id-lists that ignore a custom id:

- `providerAgents` drops it, so the picker, Providers page, handoff, and usage chip never show it.
- `AgentMark` draws a speech bubble.
- `COMMIT_MESSAGE_PROVIDERS` cannot name it. `generate` and `prDescription` fail or return `unsupported`.
- `SkillEngine` cannot name it.
- `engineCaps` uses `defaultEngineCap`. `engineName` prints the id.
- `canFork` is false because there is no spec.
- `settingsFor(undefined)` still adds prompt suggestions, so the v1 initialize advertises them when the switch is on.

`parseStored` skips a custom id that collides with `fake` or a built-in spec id.

## Tests that encode policy

These fail if the lists or flags move. They are the checks a later slice should update on purpose:

- `apps/daemon/test/agents-api.test.ts` — full id order
- `apps/daemon/test/acp-layers.test.ts` — v2 set, Cursor protocol unset, Codex wake flag, custom agent is v1
- `apps/daemon/test/acp-registry.test.ts` — Claude env and `claudeCode` tools, Codex `CODEX_CONFIG`, Cursor isolation and `CURSOR_CONFIG_DIR` only on darwin, prompt-cache fields
- `apps/daemon/test/git-message.test.ts`, `pr-description.test.ts`, `cursor-generation.test.ts` — recipes
- `packages/protocol/src/agents.test.ts` — commit-message order
- `apps/desktop/src/renderer/features/settings/providers/providerView.test.ts` — allowlist drops `gemini` and `mine`
- `apps/desktop/src/renderer/daemon/fixtureTransport.test.ts` — fixture agent keys are claude, codex, cursor

Tests that look up `agent.id === 'claude'` to flip a sample fixture are not policy. They are spread through desktop `*.test.tsx` and daemon tests that need any ready agent.

## Assumptions and limits

- Searched `apps/daemon/src`, `apps/desktop/src`, and `packages/protocol/src` for provider ids and the vendor strings in the brief. `packages/` outside protocol had no id comparisons.
- A comment that only names a vendor, with no branch, is omitted unless the comment is the only record of a behavior (rate-limit meta, question-tool title).
