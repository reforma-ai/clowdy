# Smart Worktree Creation and Background Sync Research

**Feature task:** `CLO-1185`

## Question and scope

Why Clowdy creates new worktrees from a stale local `main` even when Source Control Sync and Smart mode are enabled, and how to make worktree creation always start from fresh remote commits plus keep worktrees and the main checkout updated in the background when conflict-free.

## Summary

Four separate behaviors combine to cause stale worktrees today:

1. **Default worktree start picks local `main` and skips fetch.** `readWorktreeStart()` defaults to `'checkout'`, so `defaultWorktreeBase()` picks the main folder's checked-out branch (`main`) rather than `origin/main`. `baseCommit()` only fetches when `resolveBase()` identifies a remote-tracking ref (`refs/remotes/...`).
2. **Sync and Update never advance `main` while it is checked out in the main folder.** Both `GitRemote.#advanceDefaultBranch()` (after Sync) and `GitRemote.#advanceUpdateBase()` (during Update with auto-sync) skip or fail on a branch checked out in any worktree. Because Space main folders normally stay on `main`, local `main` freezes unless pulled manually.
3. **Standalone worktree creation never fetches at all.** `createStandaloneWorktree()` (`workspace.create`, used by the New worktree dialog) calls `resolveBase()` directly without calling `fetchBase()`, even when the base is `origin/main`.
4. **Smart mode is client-only and limited to the Branch Merge dialog.** `sourceControlPreferences.smartMode` is stored in `localStorage` and only read in `BranchMergeDialog.tsx` to fetch before branch previews and set `autoUpdateSource: true` when merging into another branch.

## Relevant files and modules

### Worktree creation and base resolution
- `apps/daemon/src/db/appSettings.ts` — `readWorktreeStart` (default `'checkout'`), `readGitAutoSync` (default `true`), daemon-persisted settings in `app_settings`.
- `apps/daemon/src/domain/workspaces.ts` — `defaultWorktreeBase`, `resolveBase`, `fetchBase`, `baseCommit`, `createNewWorkspace`, `createStandaloneWorktree`, `createPreparedStandaloneWorktree`, `ensureWorktree`, `prepareWorkspace`.
- `apps/daemon/src/commands/workspace.ts` — `workspace.create` handler calling `createStandaloneWorktree`.
- `apps/daemon/src/commands/chatMove.ts` — moves a chat into a newly created worktree via `createStandaloneWorktree`.
- `apps/daemon/src/runs/worktree-tools.ts` — agent `worktree_move` / standalone creation via `createPreparedStandaloneWorktree`.
- `apps/daemon/src/runs/threads.ts` — thread worktree creation via `createChat` (`workspace: { mode: 'new' }`).
- `apps/daemon/src/git/state.ts` — `pickDefaultBranch`, `defaultBranchOf`, `pickBase`, `baseOf`, `countChanges`, `readRefsSnapshot`.
- `apps/daemon/src/git/status.ts` — `mergeBaseOf` (comparison base resolution for status and update).

### Remote sync, merge, and safety checks
- `apps/daemon/src/git/remote.ts` — `GitRemote` (`fetch`, `pull`, `update`, `sync`, `#advanceDefaultBranch`, `#advanceUpdateBase`, `#merge`).
- `apps/daemon/src/git/branchMerge.ts` — `GitBranchMerge` (`#checkMerge` using `git merge-tree --write-tree`, `#updateSourceIfBehind`, lock ordering).
- `apps/daemon/src/git/switch.ts` — `#refuseWhileUnsettled` (`chatsWorkingIn`, `operationUnderWay`, `countChanges`).
- `apps/daemon/src/domain/places.ts` — `chatsWorkingIn(store, project, path)` checks active runs in a checkout path.
- `apps/daemon/src/git/lastFetch.ts` — `rememberFetch` / `lastFetchedAt` tracking per repository common git dir.
- `apps/daemon/src/github/gitTransport.ts` — `GitHubGitTransport` (`GitNetwork`), enforces non-interactive env (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`).
- `apps/daemon/src/git/writeEnv.ts` — `WriteEnvironment`, enforces `GIT_TERMINAL_PROMPT=0`, `LANGUAGE=C`.

### Background maintenance and lifecycle
- `apps/daemon/src/daemon.ts` — wires `gitNetwork`, `gitRemote`, `gitBranchMerge`, and periodic maintenance jobs (`WorktreeCleanup`, `ArchiveRetention`, `EventLog`, `UsageSync`).
- `apps/daemon/src/maintenance/worktreeCleanup.ts` — reference pattern for hourly daemon maintenance (`start`, `stop`, `sweep`, `AbortController`, unref'd timer, terminal/busy checks).

### Settings, protocol, and UI
- `packages/app/src/features/changes/sourceControlPreferences.ts` — client `localStorage` `smartMode` preference.
- `packages/app/src/features/changes/gitAutoSync.ts` — daemon-backed `GitAutoSync` store.
- `packages/app/src/features/changes/BranchMergeDialog.tsx` — current sole consumer of `sourceControlPreferences.smartMode`.
- `packages/app/src/features/settings/SourceControlPage.tsx` — Source Control settings page (device section vs app section).
- `packages/app/src/stores/devicePreferences.ts` — account-synced device preferences (`gitAutoSync`, `worktreeStart`, etc.).
- `packages/protocol/src/api.ts`, `packages/protocol/src/backendWorkspace.ts`, `packages/protocol/src/events.ts` — HTTP routes, `BACKEND_WORKSPACE_COMMAND_POLICY`, and snapshot/SSE types.

## Constraints

- **Non-interactive background Git:** All background fetches and merges must run with `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, and non-interactive SSH (`BatchMode=yes` / existing `GitNetwork` + `WriteEnvironment`) so background sweeps never hang waiting for prompts or passphrases.
- **Safety invariants for modifying any checkout:** Never touch a checkout when `chatsWorkingIn(store, project, path) > 0`, when `operationUnderWay(path)` is defined, when `countChanges(path) > 0` (or unreadable), or without holding the repository + place `exclusive()` locks.
- **Zero-conflict guarantee before merging:** Use `git merge-tree --write-tree <head> <incoming>` before running `git merge` so a background update never leaves conflict markers in a user's worktree.
- **Multi-device parity:** Per `AGENTS.md`, features must work identically on local and remote/enrolled daemons, and any new daemon endpoint or command needs an entry in `BACKEND_WORKSPACE_COMMAND_POLICY` (`packages/protocol/src/backendWorkspace.ts`).
- **Lock ordering:** Follow the existing lock hierarchy (`writeLine(place)` before `switchRepositoryKey(cwd)`, or `repository:<pathKey(root)>` for worktree add) to avoid deadlocks with concurrent UI git actions and chat runs.

## Verification

- Daemon unit/integration tests using real local + bare-origin git repositories (`bun test apps/daemon/test/... --timeout 20000`), mirroring `apps/daemon/test/chat-workspaces.test.ts`, `apps/daemon/test/git-remote.test.ts`, and `apps/daemon/test/worktree-removal.test.ts`.
- App Vitest tests (`bun run test` in `packages/app`) for settings UI, `devicePreferences`, and `BranchMergeDialog`.
- Protocol policy tests (`bun run test` in `packages/protocol`) if any new route or command is added.
- Typecheck and Biome lint on changed packages.

## Open questions (for Grill)

1. When creating a worktree from a local base branch (e.g., `main`), after fetching `origin/main`, how should local vs remote be resolved if local is behind, ahead, or dirty?
2. For hourly background updates of feature worktrees that have their own commits, should Clowdy create a local merge commit when conflict-free, also push it, or fast-forward only?
3. For hourly background updates of the Space's main checkout, should it update only when on the default branch, pull upstream on any branch, or also update from base when on a feature branch?
4. How should background auto-update be wired into Settings (move Smart mode to the daemon, add a dedicated toggle, or tie it to existing Sync)?

## Assumptions and limits

- Did not inspect `apps/mobile` specifically beyond confirming it bundles `@clowdy/app` and uses the same daemon protocol.
- Did not inspect `packages/app/src/features/changes/gitFacts.ts` SSE refresh hooks for background-mutated repos yet; will verify during planning whether a daemon event is needed so open Changes/sidebar badges refresh immediately after a background sweep.
