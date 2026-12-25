# Resolve cloud Space folders on desktop

Feature task: `CLO-928`

Research: [current behavior and discovery](research/index.md), [entry points](research/space-entry.md), [clone and Git access](research/git-access.md).

## Goal and decisions

- Sign-in loads Spaces as usual. Folder setup appears only after the user opens the relevant Space. A Space added mid-session uses the same screen. Task access and ready execution devices remain usable.
- Show the Space's icon and name. Each cloud folder row shows its name, existing or proposed local path, and **Locate**. A genuinely discovered candidate can show **Found existing folder**. Existing valid bindings are restored. Newly found paths are proposals until the user applies them. Prompt for a choice when separate local clones match the same repository.
- **Connect folders** applies selected existing paths without cloning. A separate **Clone selected repositories** action applies only to the selected missing repositories of the opened Space and previews each destination. Successful folders remain usable if other clone jobs fail. A folder without a Git URL can be located manually.
- Reuse the configured clone destination and Source control actions. Offer Install Git when Git is missing, repository access or host sign-in when useful, and retry or Locate after a failure. Account sign-in and Space setup do not mandate `gh` or `glab`.
- After registration with only Personal, offer Create Space without blocking Personal. Explain that a Space can group folders or repositories for one product or projects collected together, such as pet projects. A Space can be shared with a team and its tasks are shared in that Space. Use the existing creation form.
- Reuse the current profile and its paths. Import across separate profiles or operating system accounts is outside this change. Home discovery stays local and works from known Clowdy paths plus a bounded search for Git directories and files. Reuse known paths before scanning. Keep previous valid bindings and leave files at their original paths.

## Stage 1 — Discover and attach checkouts

Task: `CLO-929`. Owner: daemon implementation thread `cht_01MAPQKCRA3YBCV0TPEKMY577R` in this chat's worktree.

- [x] Expose owner-only local discovery and attach operations. Discover against cloud folder IDs and their safe Git URLs, return valid saved paths and candidates by folder ID, and support cancellation. Read local-only Git metadata without invoking hooks, network, or unrelated programs. Exclude managed clone and chat worktree roots from unattended discovery and collapse linked worktrees of the same clone to a stable primary candidate when discoverable.
- [x] Apply selected paths with revalidation and recheck local membership. Preserve existing valid paths, validate explicit mappings against cloud identities, and serialize with workspace materialization. Reuse the existing worker folder map and materialization logic, with no automatic clone. Recover stale links without dropping unrelated rows or mutating the cloud folder catalog. Return the local project identity and keep direct local execution usable after reload.

Shared boundary: `WorkerSpaceFolderDiscoveryRequest` uses `backendId`, `spaceId`, `folders` (`{ id, git }` for each `BackendFolder`). It returns `{ folders: [{ folderId, linkedPath?, candidates }] }`. `WorkerSpaceFolderAttachRequest` uses `backendId`, `spaceId`, `spaceName` and `folders` (`{ id, name, git, path }` for selected rows). Attach returns `{ projectId }`. `Transport.discoverSpaceFolders(request, signal?)` and `Transport.attachSpaceFolders(request)` use owner-only, physically local `POST /v1/backend-worker/space-folders/discover` and `/attach` respectively. The local origin check does not evaluate Git config includes, rewrites or SSH aliases. Bound discovery is best-effort; a user can still Locate a folder outside the scanned paths.

Read `apps/daemon/src/http/backendWorker.ts`, `apps/daemon/src/backend/worker/store.ts`, `apps/daemon/src/backend/worker/spaceEnsure.ts`, `packages/protocol/src/backendWorker.ts`, and the research. Own the new daemon discovery and attachment code, worker integration, routes, protocol and renderer transport including fixtures. The daemon must never send matching paths or local Git configuration to the collaboration backend.

Done when real fixture repos and a disposable worker database prove pre-existing mappings, ambiguity, stale paths, unauthorized access refusal, and successful local execution setup with no clone. Verify with focused daemon route and workspace provisioning tests and affected typechecks.

Delivered in `80f2536c3`. Independent review found that concurrent materialization for different Spaces could return the same project from `project.add`. The conditional assignment now preserves the existing binding and rejects the competing request. Final worker, route and provisioning checks passed 44 tests and two tunnel integration cases. New regressions cover competing assignment and the actual Personal project returned through a folder alias. Seven transport tests, affected typechecks, scoped Biome and diff checks passed.

## Stage 2 — Explain the first Space

Task: `CLO-930`. Owner: onboarding implementation thread `cht_01MAPQKCS902VE000BJ0FY3MWF` in this chat's worktree. Independent of Stage 1.

- [x] Show a short first-run explanation and **Create Space** action when a connected desktop account has only Personal. Keep Personal available and avoid repeating a dismissed invitation for that account. Wait for the successful Space directory read before concluding that only Personal exists.
- [x] Reuse `openAddProject` and the existing desktop layout and translations. Explain project folders, collections such as pet projects, shared tasks and team sharing in plain terms.

Read `packages/app/src/shell/Shell.tsx`, `NoProject.tsx`, `projectDialogs.tsx`, `packages/app/src/stores/RootStore.ts`, and the Space entry research. Own related shell/first-run components, tests and strings. Do not work in the folder setup flow. Stage 3 can adjust the Shell composition after this stage.

Done when the offer displays on the first eligible connected state, routes to the existing creator, and can be dismissed or hidden by the presence of another Space, while Personal remains usable. Verify through the regular shell entry point with a focused app test.

Delivered in `436e10dc4`. Thirty-five Shell and creation-form tests passed in the initial check. Independent review found that a focus-triggered refresh left previous eligibility visible. The correction clears eligibility before every read. The delayed-focus regression and the other Shell tests passed (16 total). No visual inspection was performed.

## Stage 3 — Resolve folders in an opened Space

Task: `CLO-931`. Depends on `CLO-929` and `CLO-930`. Owner: Space setup implementation thread `cht_01MAPR9BNYQHN0R89ANPANX5ZS` in this chat's worktree.

- [x] Build desktop-only folder setup with a reusable entry at the opened Space's Tasks or Agents surface. Show cloud metadata independently of daemon project info and distinguish a failed read from a genuinely empty Space. Present path proposals, Locate, ambiguous choices and persisted folders through the shared list components.
- [x] Keep Connect folders and Clone selected repositories separate. Use `getGitCloneTarget` for exact path previews and the existing clone job for progress and cancellation, with bounded work and per-folder results. Attach an explicitly completed clone to its existing cloud folder ID. Reuse Git install and credential actions in response to the relevant error.
- [x] Stop automatic provisioning of unknown folder sets when a Space opens. Use stable backend and Space IDs to keep the current Space selected when its local project appears. Refresh folder and worker state after applying. Reset the setup when Space, account or device changes, and leave existing remote workspaces usable.

Read `packages/app/src/shell/Shell.tsx`, `packages/app/src/features/agents/Screen.tsx`, `packages/app/src/stores/RootStore.ts`, `packages/app/src/features/backends/taskSource.ts`, `packages/app/src/shell/CloneRepositoryForm.tsx`, `cloneJob.ts`, and the research. Own the setup slice and its UI entry points, guard and selection integration, translations and focused tests. Reuse the Stage 1 contract.

Done when opening an unresolved Space does not clone, task access continues, selecting and attaching paths makes the local workspace available, partial clone failures stay recoverable, and a newly granted Space enters the same workflow. Verify through focused app navigation and Space setup tests, integration against the local daemon, and affected typechecks.

Independent review found two defects. Background reconciliation now resolves persisted folder IDs to protect the cloud catalog after reload, and Cancel is disabled while an attachment mutation is in flight. The reload and cancellation regressions passed in 66 focused tests across folder setup, catalog sync, enrolled devices, Shell and navigation. The group includes a real disposable daemon behind the fixture's HTTP adapter. App typecheck, scoped Biome, i18n generation and diff checks passed.

## Review, verification and delivery

- Reviewed all three stages independently. The final integration check found the default Clowdy projects directory was excluded from discovery. It now includes normal clones from that location, with a regression check that also verifies managed worktrees remain excluded. The final affected daemon run passed 44 tests.
- `./clowdy build mac` built the unpacked arm64 shell, and `codesign --verify --deep` passed. The OTA build assembled the renderer, daemon and system skills in `apps/desktop/dist/space-folder-resolution-candidate`. After the final discovery correction, the daemon was rebuilt and the local archive repacked. The archive contains the renderer entry, daemon entry and system skills manifest. Vite emitted CSS and bundling warnings without failing the build.
- README and CHANGELOG mark the desktop feature as awaiting integration. Verified work stays on `kachurun/devices`. The package was not installed or deployed. Visual review, the full suite and real external Git sign-in and clone operations were not run.
