# Constraints and how to verify later

## Constraints from the repository and this environment

- Clowdy's own repository runs the app. Do not touch the running build or its data: the real daemon keeps `~/Library/Application Support/Clowdy/daemon` (macOS); `CLOWDY_PROFILE=dev` gives a separate folder; the desktop-started local backend has its own data folder (`backendDataDir` in `apps/desktop/src/main/backends/localBackend.ts`, never two processes on one folder). Any trial needs a throwaway daemon with its own `CLOWDY_DATA_DIR`, `CLOWDY_PERSONAL_DIR`, `CLOWDY_WORKSPACES_DIR`, `CLOWDY_PROJECTS_DIR`, and a backend started with its own `CLOWDY_BACKEND_DATA_DIR` (`bun src/backend/main.ts` from `apps/daemon`). Bun only; daemon tests use `bun test` (they need `bun:sqlite`), other packages Vitest (`bun run test`). Never run `codegraph init`; the index is rebuilt with `./clowdy index`.
- Process rules: commit by path, push after commit, in a worktree commit on its branch (`GITFLOW.md`); the full test suite runs only after merge and only with the user's approval outside autopilot. Git signing needs the owner (Touch ID) in agent sessions (user memory note).
- Repository text is English; UI strings have no trailing period for single sentences; lists use the shared List components; a new package has `"license": "Apache-2.0"`; no new dependency without asking (a markdown editor already exists in `@clowdy/components`).
- A schema change in the backend carries migration and backup obligations (README: upgrades v9 to v31 each take a private backup; unsupported schemas are refused; older binaries refuse newer schemas, so a rollout order matters for a Cloud with mixed daemon and desktop versions) and a Postgres twin.
- Cloud is one backend process with in-memory worker routing (`.briefback/cloud-postgres/plan.md`): a memory feature adds no realtime fan-out; it polls.
- OTA bundles ship renderer, daemon and system skills together, but the Cloud backend is deployed separately: new routes must tolerate an older backend ("Absent on older backends" appears in `BackendResolvedSettings.canEditPolicy`). A client talking to a backend that lacks the memory routes needs a graceful off state, and a daemon too.
- Windows was not examined: the shim, and loopback to the bridge, are unverified there.

## Related existing plans to read before planning

`.briefback/canonical-spaces/plan.md`, `.briefback/distributed-backend/plan.md` and `research/` (ownership, topology, desktop-routing), `.briefback/cloud-postgres/plan.md`, `.briefback/clowdy-cli-presentation/`, `.briefback/delegation/` and `custom-delegation-roles/` (tool deny lists). Not read in full by me.

## How this could be verified

1. Backend unit tests with a real backend and temp data dir: model on `apps/daemon/test/backend-settings.test.ts` (scopes, revision conflict, access by principal kind) and `backend-tasks.test.ts` (worker as agent actor, chat-owner header, archived Space writes refused, import). Run as `bun test apps/daemon/test/<file> --timeout 20000` from the repo root or `--cwd apps/daemon`. Postgres parity: `backend-postgres-import.test.ts` needs a disposable PostgreSQL (the plan used PostgreSQL 15 and Bun 1.4.4).
2. Daemon tool tests: `apps/daemon/test/tools.test.ts`, `cli.test.ts` (examples checked against the real tools), a new test using `startHarness` and a `ScriptEngine` session that calls `memory_*` through the bridge: role gating (root writes, thread cannot, worker cannot, all can read), disabled switch, link-less project behavior, backend outage not failing a turn.
3. Prompt: a test that builds `systemPrompt` or runs a turn and inspects what the scripted engine's `start` received (`systemPrompt` string) for orchestrator, thread and worker; with notes added mid-conversation, check the next turn's index.
4. UI: Vitest with the fixture backend (`packages/app/src/features/backends/fixtureBackends.ts`) like `SettingsDialog.test.tsx`, `SettingsWindow.test.tsx`, `SkillsSection.test.tsx`; `bun run --cwd packages/app test`. i18n keys in en/es/ru.
5. Two-machine behavior: backend with two paired daemons (the harness patterns in `backend-machine-runtime.test.ts`, `backend-worker-routes.test.ts`) writing from one and reading from the other; sync of a local Space to a second backend carries memory (`backendActions.test.ts` for `migrateSpaceToBackend`).
6. Real agents (not done by tests): Claude and Codex sessions on a throwaway daemon: a Claude run writes a note and a fresh chat sees the index; a Codex run under its default preset shows how often `EPERM` forces approval; both with the provider-native memory toggles left off. Needs the owner's accounts and approval.
