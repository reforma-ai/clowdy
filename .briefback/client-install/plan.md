# Client installation and updates

**Goal:** Help people install and maintain agent clients in the selected execution environment without replacing externally managed or pinned installations.

**Decisions**

- Providers declare their own installation and release information; the daemon operates in its own execution environment.
- Unknown versions, ownership, network state and pins remain unknown; automatic mutation requires positive evidence of a safe method and no active runs.
- Give an official setup guide when a safe automatic operation is unavailable. Installers may be exercised only in disposable isolated environments, never the user environment.

**Reuse:** `AgentRegistry` discovery and refresh, `ProvidersService` sign-in sessions, and the `AgentInfo` protocol.

## Stage 1 — Codex setup guidance

**Depends on:** None.

Provide a provider-owned link to official Codex setup instructions for a missing client. The guide must explain installation in the selected environment and must not start an installer.

- [ ] Complete
  - [ ] Missing Codex exposes its setup guide through the daemon and settings
  - [ ] Independent review and focused checks

**Files:** `apps/daemon/src/providers/types.ts`, `apps/daemon/src/providers/codex/index.ts`, `apps/daemon/src/engine/acp/registry.ts`, `packages/protocol/src/agents.ts`, `apps/desktop/src/renderer/features/settings/providers/ProviderCard.tsx`, `apps/daemon/test/agents-api.test.ts`.

**Done when:** A missing Codex shows a working official setup guide, with no installer execution.
**Verify:** Typecheck, scoped lint, disposable discovery probe; coordinator runs the focused tests.
**Commits:** `14e6e887` — Codex setup guidance; checked: daemon and desktop typecheck, scoped Biome, disposable discovery probe. Not checked: UI fixture, test suites, real installation or remote environment. Independent review fixed invalid-path and environment guidance cases.

## Stage 2 — Safe maintenance jobs

**Depends on:** Stage 1.

Design provider-owned release checks and supervised maintenance jobs with explicit unknown, failure and progress state. Prove ownership and pins before updating, serialize against agent starts, refresh discovery after completion, and provide a manual alternative elsewhere. Cover onboarding and selected remote environments.

- [ ] Complete
  - [ ] Release checks and safe install/update actions
  - [ ] Provider/platform coverage and failure paths
  - [ ] Integrated verification on local and remote disposable environments

**Files:** To be selected after the run-start exclusion and installation-ownership contracts are established.
**Done when:** The task's install, update and failure scenarios pass in disposable supported environments.
**Verify:** Focused tests and disposable local/remote flow checks.
**Commits:** `46a882e3` — provider-owned Codex release checks and absent-property assertion fix. Checked: daemon and desktop typechecks, scoped Biome, independent review and disposable release probes; live npm metadata returned 0.173.0. Not checked: test suites, UI fixture, remote environment, real installer or update. Automated install and update remain open.
