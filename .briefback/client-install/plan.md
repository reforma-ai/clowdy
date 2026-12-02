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

Provider-owned release checks and supervised maintenance jobs report unknown, failure and progress state. Clowdy-managed Codex installs use immutable version directories, retaining old executables for active sessions; existing external or pinned installs use manual guidance. Refresh discovery after completion and cover onboarding and selected remote environments.

- [ ] Complete
  - [ ] Release checks and safe install/update actions
  - [ ] Provider/platform coverage and failure paths
  - [ ] Integrated verification on local and remote disposable environments

**Files:** To be selected after the run-start exclusion and installation-ownership contracts are established.
**Done when:** The task's install, update and failure scenarios pass in disposable supported environments.
**Verify:** Focused tests and disposable local/remote flow checks.
**Commits:** `46a882e3` — provider-owned Codex release checks and absent-property assertion fix. Checked: daemon and desktop typechecks, scoped Biome, independent review and disposable release probes; live npm metadata returned 0.173.0. Not checked: test suites, UI fixture, remote environment, real installer or update. Install and update were added in the next commit.

**Coverage:** Managed npm installation supports Codex, OpenCode 1, Claude, Copilot and Pi on macOS/Linux x64 and arm64; managed updates support Codex, OpenCode 1, Copilot and Pi 1. Claude updates remain manual because effective MDM and server policy cannot be inferred safely. Existing external or pinned clients and Windows remain manual. OpenCode checks v1 and v2 against their respective npm releases, with no automatic migration and a preflight for existing state. Onboarding, an actual remote Linux flow, a real running chat during update, and sign-in have not been checked.

**Partial implementation:** `9d6d083b` — supervised Codex managed installation and update, OpenCode major-specific release checks, and manual provider guides. Checked: daemon and desktop typechecks, scoped Biome, independent review, a disposable real Codex 0.173.0 installation on macOS arm64, a fake 1.0.0 to 1.1.0 update retaining its old executable, downgrade and external update refusals, and a desktop fixture render. Not checked: test suites, remote Linux, Windows, active real chat, sign-in, or onboarding.

**Partial implementation:** `10e97916` — managed OpenCode 1 and Claude installation, published Claude release check, provider-owned manual guides, and explicit safeguards for channel and policy uncertainty. Checked: daemon and desktop typechecks, scoped Biome, independent review, isolated real installs (OpenCode 1.19.6 and Claude 2.1.334) on macOS arm64, a fixture render, and disposable preflight probes. No suites run. Not checked: native Windows, remote Linux, active real chats, sign-in, onboarding, or effective Claude policy.

**Partial implementation:** `eb39e9c4` — keep maintenance results consistent across invalidated and out-of-order discovery reads and add managed Copilot support. Checked: daemon and desktop typechecks, scoped Biome, independent review, disposable stale-read/fake-update and dependency-hook refusal probes, isolated real Copilot 1.0.119 install, and ACP initialize without credentials. No test suites run. Not checked: real running chat during update, remote Linux, Windows, full Copilot authentication or future package releases.

**Partial implementation:** managed Pi v1 installation/update and Antigravity public release checks. Independent review, daemon/desktop typechecks, scoped Biome and disposable probes passed. A real Pi 1.7.0 install and pi-acp 0.0.35 session used an isolated Node 22.22.1 and dummy key. The coordinator checked the staged implementation diff (SHA-256 `eeb5a48431a6f560189e7c42bd75d6b86055aa701563169c038f6d0ea9a4883d`): daemon suites passed 41 with 1 skipped, and the desktop provider suite passed 46. Remote Linux, Windows installation, real update and sign-in remain unchecked.
