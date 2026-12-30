# Provider parity

Research only. Snapshot of the working tree on `clowdy/dev`. The provider paths checked with `git status` were clean, so this map is the committed tree, not another agent's uncommitted notifications, autopilot, or snapshot work.

## Question and scope

How do Clowdy's agent providers work today, and what blocks a design that stays maintainable at about 10 to 40 providers?

Scope: move provider-specific policy out of shared files into provider modules, and name where feature parity is possible because the agent's protocol already has a door. In scope: the nine built-in providers, custom agents, registration, launch, accounts, models, permissions, settings, prompt cache, compaction, sub-agents, effort, modes, commit-message and pull-request generation, and the desktop surfaces that special-case ids.

Out of scope: the Cursor sub-agent stall (CLO-349), except the place that handling sits. No implementation, no tests run, no vendor docs fetched, no live CLIs.

## Summary

Stage 1 of permission presets already put each built-in agent in one module and registered them only in `PROVIDERS`. The session path is one ACP engine. After a provider declares `protocol`, `fork`, `compact`, or `wakesOnBackgroundEnd`, those fields select the behavior.

Shared files that still name vendors are the scale problem. Claude Code, Codex, and Cursor own accounts, models, and runnable login. The other six are a launch spec. The desktop shows only those three (`PROVIDER_IDS`). Commit messages and pull-request text are a closed list of the same three, with the recipes in `generate.ts` and `prDescription.ts`. Tool rules and Codex config are vendor-shaped fields on the shared `SettingEffect`, applied in the registry. Custom agents are a v1 command with the generic permission pair, no model list, and no card in the app.

A later chat can add a provider by writing a module and naming it in `PROVIDERS`, and the engine will start it. The app offers it, and the git-text runners call it, only after the lists and id branches below move.

## Topic pages

- [inventory.md](inventory.md) — the nine modules, what each owns, capability matrix
- [outside-modules.md](outside-modules.md) — every provider-specific branch or configuration outside `providers/<id>`
- [boundaries.md](boundaries.md) — entry points and what shared code may know
- [parity.md](parity.md) — gaps, and whether the protocol already has a door
- [migration.md](migration.md) — scale hazards, custom-agent risks, slices

## Important files

- `apps/daemon/src/providers/types.ts` — `Provider`: `spec`, optional `read`, `login`, `freshMs`, `models`, `permissions`
- `apps/daemon/src/providers/builtin.ts` — `PROVIDERS`, the only registration, in catalog order
- `apps/daemon/src/engine/acp/catalog.ts` — `AgentSpec`, `CustomAgent`, `SettingEffect`, `chatTitleSetting`, `commitMessageSetting`
- `apps/daemon/src/engine/acp/registry.ts` — resolve, launch env, settings, permissions, custom agents, commit-message choice
- `apps/daemon/src/providers/generate.ts` — `TextGeneration` and the Claude/Codex recipes; Cursor is an id branch
- `apps/daemon/src/providers/prDescription.ts` — pull-request text; branches on `codex`, `claude`, `cursor`
- `packages/protocol/src/agents.ts` — `COMMIT_MESSAGE_PROVIDERS`, `commitMessageAgent`
- `apps/desktop/src/renderer/features/settings/providers/providerView.ts` — `PROVIDER_IDS` allowlist

## Open questions

- Whether OpenCode, Gemini CLI, Copilot, Grok, omp, or Hermes advertise ACP `mode` / `model` / `thought_level` options, `session/fork`, compaction, or prompt suggestions. Not probed.
- Whether those CLIs can list models or print a sign-in URL the current `parseSignInOutput` would catch. Not run.
- Whether Codex `fork: true` still matches `codex-acp@2.8.0`. The spec comment says the flag was turned on before a real check. Not re-checked here.
- Whether Cursor on v1 reports sub-agents in a shape the v1 mapper understands. CLO-349 was not investigated. See [outside-modules.md](outside-modules.md).
- Prompt-cache TTL and compaction commands for anyone but Claude Code and Codex. Unknown. The fields exist on `AgentSpec` and are unused.

## Assumptions and limits

- Read the working tree. Provider-related paths above were clean against HEAD. Other dirty files in the checkout were not opened for this question.
- Daemon guide: extracted `## Agents` and `## Providers` from `apps/daemon/AGENTS.md` (lines 287–364). The rest of that file was not read. Desktop `AGENTS.md` was searched, not read through.
- Background notes used, then checked against code: `.briefback/permission-modes/plan.md` (Stage 1 is done), [archived index.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/agent-accounts/research/index.md) (2026-11-18, stale on login), [archived engine-and-providers.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/message-actions/research/engine-and-providers.md) (pins and fork; Claude's pin is now `0.109.0`).
- Not opened: vendor docs, live CLIs, `bun run probe`, Windows runs, adapter source at the current pins, `packages/icons` beyond the three marks `ProviderIcon` imports.
- Tests were read where they pin policy. None were run.

## Suggested stages

Detail and test names are in [migration.md](migration.md). Order is leverage, then risk.

1. **Stop hiding agents in the desktop.** `PROVIDER_IDS` is the wall between nine registered agents and the three the app offers. Replace the allowlist with the daemon's list, and give an agent with no logo a plain mark. Leave usage-window naming as a documented convention. Check `providerView.test.ts`, `ProvidersPage.test.tsx`, `ModelPicker.test.tsx`, `ChatIcon` tests. Risk: the picker lists agents whose model catalog is empty.

2. **Move text-generation recipes into the provider.** `generate.ts` and `prDescription.ts` branch on ids, and `COMMIT_MESSAGE_PROVIDERS` repeats that set in the protocol. A provider that can write git text should declare it. Shared code keeps the process runner, the timeout, and the JSON shape of a pull-request answer. Check `git-message.test.ts`, `pr-description.test.ts`, `cursor-generation.test.ts`, `packages/protocol/src/agents.test.ts`. Risk: the fallback order (Codex, then Claude, then Cursor) is product policy and must stay explicit.

3. **Move launch effects out of `SettingEffect`.** `disallowedTools`, `allowedTools`, and `codexConfig` are Claude and Codex channels applied in `registry.ts` (`withToolRules`, `codexConfigEnv`). The registry should ask the provider to fold settings and the permission plan into env and `sessionMeta`. Person's `env` still wins. Check `acp-registry.test.ts`. Risk: merge order is easy to break; that file is the proof.

4. **Read engine names and caps from the registry.** `config.ts` names Claude and Codex caps; everyone else uses `defaultEngineCap`. `engineName` in `limits.ts` knows five ids and `fake`. A missing name already falls back to the id. A declared cap on the spec would stop a new file edit per vendor. Check `limits.test.ts`. Skills folders stay Claude and Codex: those directories are the vendors' own.

5. **Narrow the Claude-shaped ACP readers.** Tool names, parent tool-use ids, and `_claude/rateLimit` in the mappers are justified while they are "read this meta if present". `CURSOR_QUESTION_TOOL` in `runs/run-tools.ts` is Cursor policy in the run loop and can mis-label any tool titled `MCP: tool`. Move that match onto the provider. Check `acp-mapper.test.ts` and the ask-user run tests. Cursor sub-agent stall stays out of this slice.

6. **Fill parity only after a probe.** `compact`, `promptCacheTtlMs`, `permissions`, `models`, and `login` are already optional on the module. Set them when `bun run probe` or the vendor CLI shows the door. Do not invent modes for OpenCode and the rest. Check `acp-layers.test.ts` (it pins who is on v2) and `providers-models.test.ts`.

7. **Custom agents after the allowlist is gone.** `agent.add` already registers a v1 command with generic permissions and no models. The desktop never sends `agent.add`. Once stage 1 lands, a custom id still will not write commit messages or fork, which is the right default. Check `acp-registry.test.ts` (`a custom agent speaks v1`) and `agents-api.test.ts`.
