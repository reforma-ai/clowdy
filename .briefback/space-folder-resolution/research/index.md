# Reconnect cloud Space folders

Feature task: `CLO-928`

A desktop sign-in can restore the Spaces and task boards from Cloud without establishing a local checkout. This work covers showing the cloud folder list, finding local checkouts, and resolving the missing bindings on this computer.

## Current behavior

- `packages/app/src/stores/RootStore.ts` creates backend-only project records with empty `folders`. `packages/app/src/features/backends/taskSource.ts` can read the actual cloud folders through `GET /v1/spaces/:space/folders`. The desktop `ProjectsPage` and `ProjectFolders` render a daemon project and its info, so they can show a folder read error while the backend task board is available.
- `apps/daemon/src/backend/worker/store.ts` already stores machine-local `folder_links` by backend, Space, and folder ID. `apps/daemon/src/http/backendWorker.ts` exposes the existing mapping operation, and `mapFolder` requires a paired worker membership. `apps/daemon/src/backend/worker/spaceEnsure.ts` uses saved mappings before provisioning and creates or extends the local project for a specific cloud Space. A folder link whose path no longer exists must be handled as unresolved.
- `packages/app/src/features/backends/spaceSync.ts` publishes local folder metadata and Git URLs upstream. Folder resolution needs the opposite direction. Reuse cloud folder IDs and avoid calling the folder-creation or sync path to attach a checkout to an existing folder.
- A returning installation can supply exact worker links and local project folders from its existing profile. Local project paths without a stable cloud association can seed Git matching. The research does not establish a legacy profile import path across separate data directories or operating system accounts.
- Existing selective provisioning and folder endpoints were delivered in `CLO-795`. See [the canonical Spaces plan](../../canonical-spaces/plan.md) and [the workspace provisioning notes](../../../apps/daemon/src/workspace-provisioning/README.md).

See [sign-in and Space entry points](space-entry.md) for automatic provisioning and [cloning and Git access](git-access.md) for destinations and credentials.

## Discovery and matching

Look for `.git` directories and `.git` files. The latter are used by linked worktrees and some submodules. Keep discovery on this computer. Reuse recorded roots first, prune Git internals, and allow cancellation. A directory traversal can detect markers and prune subtrees without enumerating every file as `rg --files` would. Home discovery should omit symlink traversal, inaccessible directories, and Clowdy-managed worktrees as candidates unless explicitly selected. Users need a folder picker for repositories outside home.

An exact saved mapping has stronger evidence than a Git URL. Canonical Git matching derives the repository identity from its remote host and path. SSH and HTTPS equivalents can match and forks with different namespaces stay distinct. A name alone cannot identify a repository. Several real paths for one identity require a choice. A folder with no Git URL needs an exact saved mapping or a manually selected directory.

## Verification and scope

Use temporary fixture repositories and a disposable worker database. Cover a returning profile, stale paths, different remote URL forms for one repository, duplicate checkouts, non-Git folders, and repositories outside home selected manually. Test the desktop flow with one unresolved folder and with multiple Spaces. The board must remain usable while discovery runs. Cloning requires selection of folders and a destination. Verify that any saved bindings are usable by normal local workspace execution and persist through restart.

An isolated fixture verified that `rg --files --hidden --no-ignore` can discover the primary checkout's `.git/config` and the linked worktree's `.git` file, and that the worktree resolves the same local remote. Matching needs to distinguish separate clones from worktrees of one clone. No production instance or real home scan was used. The screenshot establishes a folder read failure, with the underlying folder records still unknown.

## Open decisions

- Choose where setup appears. A per-Space entry point can also resolve access granted mid-session. An account-wide review screen would need an additional entry point later.
- Newly found paths can be prefilled in the folder rows, as described by the user. The primary action needs to state whether it will link, clone, or do both. Saved exact bindings can be restored independently.
- Decide the selection default and approval scope for missing repositories. One action for explicitly selected repositories within the current Space is viable.
- Decide how prominently to present Create Space for a first registration with only Personal. The existing creation dialog is an established path.
