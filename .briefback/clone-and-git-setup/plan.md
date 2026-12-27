# Unify Git cloning, host key trust, and in-flow Git setup

Feature task: `CLO-969`.
Checkout: `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy` (`kachurun/devices`).

## Research & Settled Decisions

- **Host key verification (`accept-new`):** Level out `GitClone` (`apps/daemon/src/git/clone.ts`) and `WorkspaceProvisioner` (`apps/daemon/src/workspace-provisioning/index.ts`) so non-interactive SSH Git operations ensure `~/.ssh` exists (`0700`) and pass `StrictHostKeyChecking=accept-new` + `BatchMode=yes` when `GIT_SSH_COMMAND` is not customized (and in `GitRemote` when `core.sshCommand` is unset). Unknown first-time host keys are accepted automatically while changed known host keys remain blocked.
- **Unify daemon clone paths:** Extract a shared clone helper/pipeline in `apps/daemon/src/git/cloneEngine.ts` used by `GitClone` (`POST /v1/git/clone`), `WorkspaceProvisioner`, and `WorkerSpaceEnsurer`.
- **GitHub App & GitHub CLI fallback + pre-clone App mode:** When native Git/SSH clone fails with an auth/host/repo error on a GitHub.com remote (excluding changed host keys):
  1. Try **Clowdy GitHub App** via `GitHubGitTransport` HTTPS when connected & granted, persisting `'app'` mode in `GitHubRepositoryModes` for `owner/repo` on success and announcing `github.changed`.
  2. Else try **GitHub CLI (`gh`)** over `https://github.com/<owner>/<repo>.git` with `gh auth git-credential` when `gh` is installed and signed in, keeping HTTPS `origin`.
  3. Else if the GitHub repository is publicly accessible anonymously, clone via `https://github.com/<owner>/<repo>.git` with `remote.origin.pushurl=<address>`.
  4. Never bypass `team`-mode isolation (`gitIdentities === 'team'`) or non-owner execution guards in `WorkerSpaceEnsurer`.
- **Uniform This device / Remote device UX:** All Clone triggers (`spaceClones.clone`, `CloneJob`, **Edit folders**, Folder overview **Clone**, **Source control** panel **Clone repository**, `DraftChat`) work identically over local and remote `Transport` instances.
- **Calm errors & in-flow Set up Git modal:** Translate Git/SSH/GitHub clone errors into calm copy (`warning` tone) via `packages/app/src/features/spaceFolders/cloneErrorCopy.ts`, and open `packages/app/src/features/changes/GitSetupModal.tsx` (reusing `GitHubCards` / `GitHubAppConnection` wrapped in `PlaceTransportProvider` + `RootStoreProvider`) with one-click Retry.

## Stage 1 — Unify daemon clone pipeline, SSH host key trust, and GitHub/gh fallback

Task: `CLO-970` (Done)

- [x] Extract shared daemon Git clone / SSH environment / GitHub fallback pipeline (`apps/daemon/src/git/cloneEngine.ts`) and wire `GitClone`, `WorkspaceProvisioner`, and `WorkerSpaceEnsurer` to use it consistently.
- [x] Ensure `~/.ssh` (`0700`) and `StrictHostKeyChecking=accept-new` + `BatchMode=yes` apply uniformly when `GIT_SSH_COMMAND` (and `core.sshCommand` in `GitRemote`) is unset.
- [x] Implement ordered GitHub fallback (`Clowdy GitHub App` with `'app'` mode persistence -> `gh` HTTPS credential -> public GitHub HTTPS), preserving `team` and non-owner isolation.
- [x] Emit structured clone error classification (`GitErrorDetails.reason` / `repository` / `GitHubAccessDetails`) across `@clowdy/protocol`, `apps/daemon/src/http/sse.ts`, and `packages/app/src/daemon/httpTransport.ts`.
- [x] Verify with `clone-engine.test.ts`, `git-clone.test.ts`, `workspace-provisioning.test.ts`, `git-write-env.test.ts`, `backend-github-onboarding.test.ts`, and `git-remote.test.ts`, plus protocol + daemon typechecks & Biome lint.

## Stage 2 — Friendly clone errors and in-flow Git setup modal

Task: `CLO-971` (Done)

- [x] Add calm, friendly localization strings in `packages/i18n/messages/desktop/{en,es,ru}.json` and rebuild `@clowdy/i18n`.
- [x] Build shared `GitSetupModal` reusing `GitHubCards` / `GitHubAppConnection` over `PlaceTransportProvider` and `RootStoreProvider` identically for `This device` and `Remote device`.
- [x] Route setup-needed Clone errors in `spaceClones.ts`, `cloneJob.ts`, `CloneRepositoryForm.tsx`, and `SpaceFolderRow.tsx` to `GitSetupModal` with calm warning styling and one-click retry.
- [x] Verify with `GitSetupModal.test.tsx`, `cloneJob.test.ts`, `CloneRepositoryForm.test.tsx`, `SpaceFolders.test.tsx`, `SpaceFoldersDialog.test.tsx`, `GitHubSection.test.tsx`, `EnrolledSpace.test.tsx`, `httpTransport.test.ts`, `cloneTransport.test.ts`, plus app & i18n typechecks.

## Stage 3 — Integrated verify, screenshot check, review, and Docker 2 server verify

Task: `CLO-972` (Done)

- [x] Run integrated focused test suites across `packages/protocol`, `packages/i18n`, `apps/daemon` (`70/70` across 5 files; `89/89` on `git-remote.test.ts`), `packages/app` (`199/199` across 9 files), and `apps/desktop` typecheck + Biome lint (`26` files).
- [x] Capture and inspect fixture screenshot of `GitSetupModal` (`650px` layout verified via `apps/desktop/scripts/screenshot.ts`).
- [x] Run independent `review` thread (`cht_01MATCKXG8JHX9TNN9QYBTK1FX`) and resolve both defects + minor observations.
- [x] Rebuild and install `clowdy-server` (`1147-dev.20261227000731`) onto Docker hosts and commit on `kachurun/devices`.
