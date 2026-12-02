# Boundaries

## Summary

Shared code may know an agent as data: an id, a spec, and the optional methods on `Provider`. It may not need a new `if (id === '…')` to start a session, apply a permission preset, list models, or show a prompt-cache hint. It still knows Claude and Codex by the shape of `SettingEffect`, and Claude, Codex, and Cursor by the git-text lists.

Stage 1 of `.briefback/permission-modes/plan.md` already deleted `KNOWN_AGENTS` and `MODEL_ROUTES`. The leftovers below are what that move kept on purpose, plus policy that landed in shared files afterward.

## How a run starts

1. `PROVIDERS` (`builtin.ts`) is the default list for `AgentRegistry`, `ProvidersService`, and `ModelCatalog`. Tests pass another list.
2. `AgentRegistry.list` walks specs, then custom agents (`entries`).
3. `AgentRegistry.resolve` finds the program (`Discovery.find` on `spec.programs`, or the custom command), builds env, and returns a `ResolvedAgent`. Package launches become `bun x --bun <pin>` with `pathEnv` pointing at the user's binary.
4. `AcpSession` picks v1 or v2 from `ResolvedAgent.protocol` (`session.ts`). Both layers send `clientMeta`, session meta, MCP, and `applyChoices`.
5. `ProvidersService.decorate` attaches account fields when the provider has `read` or `login`.
6. `ModelCatalog.get` calls `provider.models` or returns `unavailable`.
7. Permission plan comes from `provider.permissions` or `clientPermissions`. The engine sets the `mode` option when the plan has one, and answers permission requests with `ask` or `allow` (`conversation.ts`, `session.ts`). The core does not switch on id. That part of the permission-modes decision holds.

`probeTarget` builds the same env as a run, including scrub and overrides, and skips `isolation`. Account reads and sign-in therefore see `CLAUDE_CONFIG_DIR` or `CODEX_HOME` from the person's override, and they see the person's Cursor config rather than the per-run directory. The daemon guide states this. Only `PATH` is taken from the login shell (`Discovery`).

## What shared code may know

Safe as shared data, already on `AgentSpec` or `AgentInfo`:

- How to find and start the program (`programs`, `launch`)
- Which ACP layer (`protocol`, default v1)
- Flags the engine already honors without an id: `elicitation`, `wakesOnBackgroundEnd`, `fork`, `compact`, `promptCacheTtlMs`, `taskTools`, `scrub`, `sessionMeta`, `clientMeta`, `isolation`, `env`
- Permission presets as `PermissionSupport.apply`, returning `mode`, `effect`, and `answer`
- Account and model methods as optional functions

Should stay shared because every agent hits the same code:

- ACP session lifecycle, v1/v2 layers, tool bridge, `clowdy` CLI shim, permission classifier and grants (`engine/acp/permission.ts`), turn scheduling, caps machinery in `EngineLimits` (the named numbers in `config.ts` are the policy, the class is not)
- `ModelCatalog` cache, `ProvidersService` cache and `LoginSessions` process control
- `parseSignInOutput` until a vendor's login output does not match it
- Desktop rendering that reads `AgentInfo` fields: permission radios, `canCompact`, `promptCacheTtlMs`, sign-in status

Should not stay as vendor-shaped fields:

- `SettingEffect.disallowedTools`, `allowedTools`, `codexConfig`, and `withToolRules` writing `claudeCode`
- `RECIPES` and the Cursor branch in `TextGeneration` and `PullRequestDescriptions`
- `COMMIT_MESSAGE_PROVIDERS` and `PROVIDER_IDS`
- `SkillEngine` as a closed union, if a third skill root appears. Until then it matches two real directories
- `CURSOR_QUESTION_TOOL` in the run loop
- `Gauges.rateLimit` hard-wired to `_claude/rateLimit` if a second vendor starts sending a quota on `usage_update`

## What Stage 1 left in shared files

From the plan's implementation notes, still true in this tree:

- `providers/parse.ts` holds `jsonObject`, `planLabel`, and `text`
- Account objects (`claudeAccount`, `codexAccount`, `cursorAccount`) are `Pick<Provider, …>` spreads into the module
- `chatTitleSetting` and `commitMessageSetting` live in `catalog.ts`
- `ModelCatalog` stayed in `providers/models.ts` with no vendor parser
- `daemon.ts`, command context, and `probe.ts` still default to `PROVIDERS` rather than taking the list at the call site
- `ProvidersService.decorate` adds nothing when the provider has neither `read` nor `login`

Stage 2 then added `permissions` on `Provider` and `modePermissions` in `providers/permissions.ts`. That is the intended hook. Claude and Codex call it. Cursor and the six spec-only agents do not, and they get the generic pair. That is data, not an id branch.

After those stages, git text and the desktop allowlist grew as id lists. They are the main leftover.

## Custom agents and the boundary

A custom agent never goes through a `Provider`. The registry's custom branch is the whole contract: v1, generic permissions, no model catalog, suggestions flag, optional `taskTools` and `elicitation`. Shared code that only reads `Provider` methods (`models`, `read`, `login`) correctly skips them. Shared code that filters to three ids drops them. Shared code that advertises prompt suggestions still includes them.

`chatWritability` looks up the chat's engine in the full `AgentInfo` list, so a chat already bound to a custom id or to OpenCode is judged by status and sign-in. The composer will not offer that id for a new chat, because `useModelChoice` uses `providerAgents`.

## Relevant files and modules

- `apps/daemon/src/providers/builtin.ts` — registration
- `apps/daemon/src/engine/acp/registry.ts` — `resolve`, `build`, `probeTarget`, `canFork`, `compactCommand`, `taskChannel`
- `apps/daemon/src/engine/acp/session.ts` — layer choice
- `apps/daemon/src/engine/acp/engine.ts` — `canFork` from the registry
- `apps/daemon/src/providers/service.ts` — `decorate`, `signedIn`
- `apps/daemon/src/providers/models.ts` — `ModelCatalog`
- `apps/daemon/src/daemon.ts` — wires registry, service, catalog from `PROVIDERS` (not re-read line by line; the plan's note matches the defaults in the three constructors)
- `apps/desktop/src/renderer/features/settings/providers/providerView.ts` — the UI allowlist

## Constraints

- Person's env override wins over spec env, isolation, and merged `CODEX_CONFIG`. Tests in `acp-registry.test.ts` require that.
- A mode, model, or effort the session does not offer is logged and left to the agent, unless `strictModel` is set (threads and workflow workers). `applyChoices` does this for every agent.
- Fork uses a JetBrains `_meta` extension inside the v2 layer. The capability bit is `AgentSpec.fork`. Turning the flag on for an agent that does not implement the extension makes Fork fail at runtime. The catalog comment says to re-check on every pin bump.
- `CLOWDY_AGENT_PERMISSIONS` remains the fallback when an engine runs without a registry. The permission-modes plan kept it for tests and probes.

## Open questions

- Whether `withToolRules` should no-op unless the provider opted into Claude's meta. Today any non-empty tool list creates a `claudeCode` key.
- Whether prompt-suggestions injection should be opt-in. Today every agent advertises the capability when the shared switch is on, including agents whose programs ignore it.

## Assumptions and limits

- `daemon.ts` construction was taken from the Stage 1 note and from the constructors defaulting `providers` to `PROVIDERS`. The wiring file was not re-read end to end.
