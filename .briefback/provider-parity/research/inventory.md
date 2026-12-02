# Inventory

## Summary

Nine built-in providers are registered in one list. Three of them implement vendor methods. Six are a launch spec. The `Provider` interface is already the extension point Stage 1 created: a new agent is a module plus one line in `PROVIDERS`. Capability differences below are missing methods and unset spec fields, not a second registry.

## How it works

`PROVIDERS` in `apps/daemon/src/providers/builtin.ts` is the only registration. Order is the agents list order: Claude Code, Codex, Cursor, OpenCode, Gemini CLI, GitHub Copilot CLI, Grok, omp, Hermes.

`AgentRegistry` (`apps/daemon/src/engine/acp/registry.ts`) copies each `provider.spec` and appends custom agents from `agents.json`. `ProvidersService` and `ModelCatalog` look up the same list by id. A provider without `read` is not probed. A provider without `models` answers `unavailable`. A provider without `permissions` gets `clientPermissions` (`ask` and `full`, default `full`).

`Provider.login` is `{ args }` and is what `LoginSessions` spawns. `AgentSpec.login` is the command string shown on `AgentInfo.login`. OpenCode, Gemini, omp, and Hermes set the string and do not set `Provider.login`, so the app can print the command and cannot run it (`canSignIn` stays unset).

`settingsFor` in the registry appends a `promptSuggestions` switch to every agent whose spec does not already declare that id. Claude Code declares it and attaches an env effect. Everyone else gets the switch as a daemon-only flag: the engine advertises `session.promptSuggestions` when it is on. Codex's module does not declare the switch; the registry adds it.

## What each module owns

| Module | Spec beyond launch | Methods |
| --- | --- | --- |
| `providers/claude/` | Package `@agentclientprotocol/claude-agent-acp@0.109.0`, `protocol: 'v2'`, `elicitation`, `compact: '/compact'`, `promptCacheTtlMs` 1 hour, `fork: true`, env caps and thinking display, eight settings, scrub of Anthropic keys, `sessionMeta.claudeCode.options.disallowedTools` | `read` + `login` (`claude/account.ts`), `models` (`claude/models.ts`), `permissions` via `modePermissions` (default `auto`) |
| `providers/codex/` | Package `@agentclientprotocol/codex-acp@2.8.0`, `protocol: 'v2'`, `elicitation`, `wakesOnBackgroundEnd`, `compact`, `promptCacheTtlMs` 30 minutes, `fork: true`, four settings, scrub of OpenAI keys | `read` + `login` (`codex/account.ts` through `appserver.ts`), `models`, `permissions` (default `auto`) |
| `providers/cursor/` | Binary `cursor-agent` or `agent` with `acp`, `isolation` on darwin (`CURSOR_CONFIG_DIR`), `clientMeta.parameterizedModelPicker`, commit-message setting | `read` + `login` + `freshMs` (`cursor/account.ts`; usage uses the dashboard token), `models` (`cursor/models.ts`), `generate.ts` for git text. No `permissions` |
| `providers/opencode.ts` | Binary `acp`. `login` string `opencode auth login` | none |
| `providers/gemini.ts` | Binary `--acp`. `login` string `gemini` | none |
| `providers/copilot.ts` | Binary `--acp` | none |
| `providers/grok.ts` | Binary `agent stdio` | none |
| `providers/omp.ts` | Binary `acp`. `login` string `omp login` | none |
| `providers/hermes.ts` | Binary `acp`. `login` string `hermes login` | none |

Shared files that are part of the provider area, not a vendor:

- `providers/types.ts` — `Provider`, `ProbeContext`, `PermissionSupport`, `PermissionPlan`
- `providers/permissions.ts` — `clientPermissions`, `modePermissions`
- `providers/parse.ts` — `jsonObject`, `planLabel`, `text` (moved here in Stage 1 because Claude and Codex both parse JSON)
- `providers/appserver.ts` — `withAppServer`, JSON-RPC for a short-lived process. Codex account and models use `app-server`. Cursor models pass `['acp']`
- `providers/service.ts` — `ProvidersService.decorate`, cache, sign-in wiring
- `providers/login.ts` — `LoginSessions`, `parseSignInOutput` (generic URL and code scrape)
- `providers/models.ts` — `ModelCatalog` only. Vendor parsers live in the modules
- `providers/builtin.ts` — `PROVIDERS`
- `providers/announce.ts` — `agents.changed`
- `providers/generate.ts` and `providers/prDescription.ts` — shared runners that still contain vendor recipes. See [outside-modules.md](outside-modules.md)

Claude permission modes (`claude/index.ts`): `ask` → `default`, `accept-edits` → `acceptEdits`, `auto` → `auto`, `full` → `bypassPermissions`. The first three add `Bash(clowdy:*)` to `allowedTools`. Codex: `ask` → `read-only`, `accept-edits` → `workspace-write`, `auto` → `agent`, `full` → `agent-full-access`. No extra effect. Claude's `plan` mode and Codex permission profiles are absent, matching the permission-modes plan.

Cursor account is the exception the daemon guide names: `readCursorToken` reads the keychain item `cursor-access-token` (then `auth.json`) and calls `https://api2.cursor.sh`. The comment in `cursor/account.ts` says the token is not kept and goes only to that dashboard. Other reads do not take a token.

## Capability matrix

Observed in the modules and in `settingsFor`. "Declared" means the spec or method exists. "Injected" means the registry adds it. Empty means the field or method is absent. Vendor support for an empty cell is in [parity.md](parity.md), not assumed here.

| | Claude | Codex | Cursor | OpenCode | Gemini | Copilot | Grok | omp | Hermes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ACP launch | package | package | own binary | own binary | own binary | own binary | own binary | own binary | own binary |
| Protocol | v2 | v2 | v1 (unset) | v1 | v1 | v1 | v1 | v1 | v1 |
| Models method | yes | yes | yes | | | | | | |
| Account read | yes | yes | yes | | | | | | |
| Runnable login | yes | yes | yes | string only | string only | | | string only | string only |
| Native permission modes | four, default auto | four, default auto | generic pair | generic pair | generic pair | generic pair | generic pair | generic pair | generic pair |
| Memory setting | yes | yes | | | | | | | |
| Sub-agent setting | yes (tools) | yes (Codex config) | | | | | | | |
| Chat title setting | yes | yes | | | | | | | |
| Commit-message setting | yes | yes | yes | | | | | | |
| Prompt suggestions | declared + env | injected | injected | injected | injected | injected | injected | injected | injected |
| Prompt-cache TTL | 1 h | 30 min | | | | | | | |
| Compact command | `/compact` | `/compact` | | | | | | | |
| Fork flag | true | true | | | | | | | |
| Elicitation flag | true | true | | | | | | | |
| Wake on background end | | true | | | | | | | |
| Isolation dir | | | darwin only | | | | | | |
| Client meta | | | model picker | | | | | | |
| `taskTools` | default cli | default cli | default cli | default cli | default cli | default cli | default cli | default cli | default cli |

No built-in sets `taskTools`. The shell door is the default (`AgentRegistry.taskChannel`). A custom agent can set `"taskTools": "mcp"` in `agents.json`.

## Relevant files and modules

- `apps/daemon/src/providers/builtin.ts` — `PROVIDERS`
- `apps/daemon/src/providers/types.ts` — `Provider`
- `apps/daemon/src/providers/claude/index.ts` — `claude`
- `apps/daemon/src/providers/codex/index.ts` — `codex`
- `apps/daemon/src/providers/cursor/index.ts` — `cursor`
- `apps/daemon/src/providers/opencode.ts`, `gemini.ts`, `copilot.ts`, `grok.ts`, `omp.ts`, `hermes.ts` — spec-only providers
- `apps/daemon/src/engine/acp/catalog.ts` — `AgentSpec`, `CustomAgent`
- `apps/daemon/src/engine/acp/registry.ts` — `settingsFor`, `entries`

## Constraints

- `apps/daemon/test/agents-api.test.ts` expects `GET /v1/agents` ids in `PROVIDERS` order, exactly those nine.
- `apps/daemon/test/acp-layers.test.ts` expects v2 to be exactly `claude` and `codex`, and `cursor.protocol` to be unset.
- Pin rule from the daemon guide: an adapter version must be at least three days old or `bun x` can refuse it when `minimumReleaseAge` is set. Codex's comment records a pin that was chosen before that age.
- Stage 1 of `.briefback/permission-modes/plan.md` is done (`8a4bc0d` and follow-ups). Do not treat "one file per provider" as remaining work. What that stage left in shared files is in [boundaries.md](boundaries.md).

## Assumptions and limits

- Matrix cells are from the source of the modules and `settingsFor`. No CLI was asked what it can do.
- Codex `fork: true` is set in source. The comment on that flag says it was not checked against the adapter when it was turned on.
