# Migration

## Summary

The engine can start a 10th provider from a module and a line in `PROVIDERS`. The app, the git-text runners, and `SettingEffect` cannot. Slices below move those lists without re-doing Stage 1 (one module per provider, already landed).

## Scale hazards

Files or types that grow one edit per vendor, or that mis-handle a vendor they do not name:

| Hazard | Why it breaks at 40 |
| --- | --- |
| `PROVIDER_IDS` and every `providerAgents` caller | The daemon lists the agent. Settings, the composer, handoff, new-chat defaults, the usage chip, and `AgentMark` do not |
| `COMMIT_MESSAGE_PROVIDERS` in protocol, registry, `message.ts`, `createPullRequest.ts`, and Source Control | A fourth writer needs a protocol enum change, a recipe branch, and a UI label. Order is product policy (Codex first) |
| `TextGeneration.run` and `PullRequestDescriptions.generate` | Id branches and a `RECIPES` record. Cursor is outside the record |
| `SettingEffect` tool fields and `codexConfig` | A new vendor's launch knob does not fit. `withToolRules` would still emit `claudeCode` |
| `config.ts` `engineCaps` and `limits.ts` `NAMES` | A named cap or a friendly pause message is a shared-file edit. Unnamed ids already work, with the default cap and the raw id |
| `SkillEngine` | A third skill root cannot be typed. Justified while only Claude and Codex have those folders |
| `acp-layers.test.ts` | Pins the v2 set to `['claude', 'codex']` and Cursor's protocol to unset. A provider that is honestly v2 must update the test. That pin is useful. It should keep asserting "who declared v2", not "v2 is forever these two names" if the declaration moves |
| `agents-api.test.ts` | Pins the full id list in order. Adding a provider is a one-line expectation update. Keep it. It stops a silent reorder |
| `providerView.ts` window ids | New usage readers must use the id convention or the badge lies |
| `parseSignInOutput` | One regex for every login. A vendor that prints a code in another shape looks signed-in with no link |
| `CURSOR_QUESTION_TOOL` | Any agent whose tool title is `MCP: tool` loses that call from the stream |
| `FORKABLE_ENGINES` | Fixture-only, and already behind Codex's `fork` flag. More agents with `fork: true` will look unforkable in `?fixtures` |
| JetBrains fork meta inside v2 | Safe while `fork` stays opt-in. Dangerous if someone sets `fork: true` because the agent speaks v2 |

`PROVIDERS` order itself is fine as the catalog order. One list, one test. Do not copy that order into a second allowlist.

## Custom-agent and compatibility risks

- Custom agents are v1 with generic permissions, no models, no fork, no compact, no cache TTL, empty scrub. That is the contract in `AgentRegistry.build`. Widening it means new JSON fields, not an id branch.
- They are invisible in the UI allowlist. `chatWritability` still understands a chat whose `engine` is a custom id, if something else created the chat (`CLOWDY_ENGINE`, `agent.add`, a project setting written by hand).
- `agent.add` exists on the daemon and in the fixture transport. No desktop screen sends it.
- An id in `agents.json` that matches a built-in is dropped by `parseStored`.
- Shared prompt-suggestions injection advertises the ACP capability to custom agents and to the six spec-only providers. If their programs ignore unknown initialize fields, this is harmless. If a program rejects unknown `_meta` or capabilities, sessions fail. **Unknown** which binaries are strict. The layers already send `clientMeta` only when set, and prompt suggestions only when the switch is on.
- `NEVER_INHERITED` strips Claude Code entrypoint variables from every child, including git and other agents. That is intentional for a daemon started inside Claude Code. A vendor that needed one of those names would not get it.
- Moving `withToolRules` must keep the merge order the registry tests lock: spec env, isolation, setting effects, Codex config, `pathEnv`, then the person's env.
- `COMMIT_MESSAGE_PROVIDERS` order is load-bearing for old profiles that enabled the setting on more than one agent. A derived "whoever has the setting" list still needs a documented tie-break.
- Cursor usage reads a live token. A refactor that routes all reads through "run the CLI and parse stdout" would drop that path. Keep it inside `cursor/account.ts`.
- Permission presets are a closed protocol vocabulary of four. A fifth is a protocol change, which the permission-modes plan already says. Do not invent per-vendor preset ids in the UI.
- Desktop fixture `FORKABLE_ENGINES` and compact checks are a second policy. After `fork` or `compact` moves, update the fixture or it will lie.

## Slices

Each slice is a proposal. Nothing here is scheduled.

### 1. Desktop list follows the daemon

**Outcome.** Every ready built-in, and later every custom agent, can appear in Settings, the composer, handoff, and the usage chip. Agents without a logo get the ring or the speech bubble they already have for unknown ids.

**Owns.** `providerView.ts` (`providerAgents`), `AgentMark.tsx`, `ProviderIcon.tsx` if new marks are added, callers that assume the three-card order (`NewChatChoices`, `useModelChoice`, `UsageStatus`, `chatProvider.handoffAgents`).

**Stays shared.** `isUsableProvider`, usage percents, `headlineWindow` id convention, permission radios, account lines. Those already take `AgentInfo`.

**Risk.** The picker lists OpenCode and the rest with an empty model catalog (`ModelCatalog` returns `unavailable`). The UI must already tolerate no models; confirm in `ModelPicker` before calling this done. Custom agents appear only if this slice includes `custom: true` rows. Doing built-ins first is safer.

**Check.** `providerView.test.ts` (it currently expects `gemini` and `mine` to be dropped), `ProvidersPage.test.tsx`, `ModelPicker.test.tsx`, `ChatIcon.test.tsx`, `UsageStatus.test.tsx`, `fixtureTransport.test.ts` (fixture still has three agents; that can stay). No daemon test required if the daemon list is unchanged.

### 2. Git-text recipes live on the provider

**Outcome.** `TextGeneration` and `PullRequestDescriptions` ask the provider for a recipe or return "unsupported". `COMMIT_MESSAGE_PROVIDERS` becomes "providers that declare git text", with the current order kept as the tie-break.

**Owns.** `providers/generate.ts` (runner stays, `RECIPES` and the Cursor branch leave), `providers/prDescription.ts`, `providers/cursor/generate.ts` (already the Cursor body), new recipe modules beside Claude and Codex if the functions are large, `packages/protocol/src/agents.ts`, `commands.ts` enum, `registry.setCommitMessageProvider`, `git/message.ts`, `git/createPullRequest.ts` (error strings that say Codex or Cursor), `SourceControlPage.tsx`.

**Stays shared.** Timeouts, temp dirs, abort, the pull-request JSON parser, the rule that the person's repo config is not written, `signedIn` before spending the plan.

**Risk.** Commit-message fallback order and the Codex `config.toml` allowlist in `modelOptions`. Pull-request `too_large` is Cursor-only today; the error string in `createPullRequest.ts` assumes that. A provider that can fail `too_large` needs its own sentence or a generic one.

**Check.** `apps/daemon/test/git-message.test.ts`, `pr-description.test.ts`, `cursor-generation.test.ts`, `git-create-pull-request.test.ts`, `packages/protocol/src/agents.test.ts`, desktop `SettingsWindow.test.tsx`, `CommitBox.test.tsx`, `SourceControl` tests if present.

### 3. Provider applies its own launch effects

**Outcome.** `SettingEffect` in shared code is env plus opaque session meta. Claude folds tool rules into `claudeCode`. Codex folds keys into `CODEX_CONFIG`. The registry stops naming either.

**Owns.** `catalog.ts` `SettingEffect`, `registry.ts` `appliedSettings`, `codexConfigEnv`, `withToolRules`, `claude/index.ts`, `codex/index.ts`. Permission `effect` from `modePermissions` must still reach Claude's `allowedTools`.

**Stays shared.** Override merge, "person's env wins", `null` removes a variable, isolation directories, package vs binary launch.

**Risk.** Highest of the structural slices. `acp-registry.test.ts` encodes the current env objects in detail, including `Workflow` staying disallowed and a user `CODEX_CONFIG` replacing the merge. A wrong fold changes what the adapter sees with no type error.

**Check.** `acp-registry.test.ts` first, then `acp-session.test.ts` for session meta, `agents-api.test.ts` for settings on `AgentInfo`.

### 4. Names and caps from the spec

**Outcome.** Pause text uses `AgentRegistry.nameOf` (or `AgentSpec.name`) instead of `NAMES`. A non-default run cap is a spec field read when the config is built, so `CLOWDY_MAX_RUNS_CLAUDE` can remain as an override without a new key per vendor. Skills stay as they are.

**Owns.** `runs/limits.ts`, `config.ts`. Optionally `AgentSpec` if a cap moves there.

**Stays shared.** `EngineLimits` math, `SkillEngine`, project skill roots. Those folders are Claude's and Codex's, not a generic list.

**Risk.** Low. Unnamed engines already use `defaultEngineCap` and the raw id. Env overrides `CLOWDY_MAX_RUNS_CLAUDE` and `_CODEX` must keep working.

**Check.** `apps/daemon/test/limits.test.ts`, any test that asserts the pause sentence.

### 5. Question-tool match moves to the provider

**Outcome.** `isQuestionTool` asks the provider which titles count as `ask_user`, defaulting to the real tool name only. Cursor keeps `MCP: tool` in its module.

**Owns.** `runs/run-tools.ts`, `runs/driver.ts` (call site only), `providers/cursor/index.ts`.

**Stays shared.** The decision to hide that call and show a question card. Mapper reads of `claudeCode.toolName` and `parentToolUseId` stay as "if this meta is present", which is glue, until a second stamp exists. Rate-limit meta stays until a second vendor sends one. Do not fold CLO-349 into this slice.

**Risk.** A Cursor question shown as a failed tool, or a real tool swallowed because its title matches. Medium, and easy to see in a scripted ACP test.

**Check.** Daemon tests that cover `ask_user` and `isQuestionTool` (search `CURSOR_QUESTION_TOOL` and `MCP: tool` in `apps/daemon/test`). `acp-mapper.test.ts` if the matcher moves near the mapper.

### 6. Parity fills, one probe at a time

**Outcome.** For one provider, set only the spec fields a probe or a CLI reading justifies: `protocol`, `permissions`, `models`, `login`, `compact`, `promptCacheTtlMs`, `elicitation`. Record the probe next to the module comment the way Claude and Codex already do.

**Owns.** That provider's module, plus `acp-layers.test.ts` if `protocol` changes.

**Stays shared.** `applyChoices`, generic permissions, `ModelCatalog`, `LoginSessions`.

**Risk.** A wrong `protocol: 'v2'` or `fork: true` breaks sessions or offers Fork that the adapter rejects. The layers test is the guard for protocol. Fork has no such guard beyond the flag.

**Check.** `acp-layers.test.ts`, `providers-models.test.ts`, `providers-login.test.ts`, `providers-service.test.ts`, and `bun run probe <id>` from `apps/daemon` (not run in this research). Desktop `ProvidersPage.test.tsx` if a card starts showing presets.

### 7. Custom agents in the UI

**Outcome.** After slice 1, a screen can call `agent.add` and the new id shows up. It stays v1, generic permissions, no model list, no git text, no fork.

**Owns.** A desktop surface that does not exist yet, plus fixture coverage. Daemon contract is already `commands/agents.ts` and `CustomAgent`.

**Stays shared.** The custom branch of `AgentRegistry.build`. Do not give custom agents `SettingEffect` channels.

**Risk.** An added command that is not ACP will fail at session start with an engine error. The registry only checks that the file exists. Prompt-suggestions advertisement (see risks above) hits them first.

**Check.** `acp-registry.test.ts` (custom v1, task channel), `agents-api.test.ts` (add, update, remove). Desktop tests for the new screen once it exists.

## Suggested order

1, then 2, then 3. Slices 4 and 5 are small and independent of 2 and 3. Slice 6 waits on probes and can be one provider at a time after 1, so the new card is visible. Slice 7 waits on 1.

Do not start by moving spec objects again. They already live in the modules.

## Assumptions and limits

- Test names are from the tree. They were not executed. A later chat should run the named files, not the whole suite, unless the slice touches the session path (slice 3 and a protocol change in slice 6).
- Slice 1's "empty catalog is ok" is inferred from `ModelCatalog` returning `unavailable` and `useModelChoice` allowing a choice with no model row. The picker's empty state was not clicked.
