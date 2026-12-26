# Worker workspace provisioning

`WorkspaceProvisioner` is a worker-local service used during Space provisioning (`WorkerSpaceEnsurer`). It does not register a transport operation, change the backend database, or start an agent. The caller must authorize the execution before calling it.

## Integration

1. Construct one `WorkspaceProvisioner(absoluteManagedRoot, links)` per worker. Give it a dedicated machine-local directory. Load `FolderLink[]` from trusted worker configuration; never take `rootPath` from a backend execution payload. Reconstruct the service after changing links.
2. Obtain the canonical Space folders from the backend. Adapt each logical folder to `PortableFolder`: stable `id`, and `git: {url}` for a Git repository. Do not use a display name or a desktop path as identity. Preserve backend and Space IDs exactly.
3. After transport authorization, call `prepare({backendId, spaceId, folders, workspace})`. Pass every Space folder. Root mode uses `{mode: 'root'}`; worktree mode uses `{mode: 'worktree', folderId, workspaceId, base}`. Keep `workspaceId` stable across retries and shared-chat continuation. `base` names a local or remote branch, such as `main` or `origin/main`. A new worktree from an explicit remote branch fetches that remote first; an existing worktree is reused without fetching or moving its branch.
4. Await the complete result before accepting an agent turn. Select its execution `path` by logical folder ID. Use `rootPath` as the original checkout, and keep physical paths in worker state. A returned `dirty` flag describes the execution path; no uncommitted file is copied, stashed, reset, or transferred.
5. If folder setup is needed, run the existing `runSetup` from `domain/workspaceSetup.ts` after provisioning and before agent execution, using the returned root/workspace paths. This service does not run repository setup commands.
6. Map `ProvisionError.code` into the eventual operation result. A `busy` result means retry after the active operation finishes. Do not report accepted execution as successful provisioning. Partial success is retained: a later retry reuses earlier clones.

`backend/worker/spaceEnsure.ts` (`WorkerSpaceEnsurer`, invoked by the workspace tunnel's `space-ensure` control message from `POST /v1/machines/:id/spaces/:space/ensure`) calls `prepare` in root mode for every Space folder and lets the daemon's own chat worktree rules make a chat's worktree from the prepared root; the worktree mode here is not used by it yet.

Space provisioning does not travel through the durable `WorkerOps` queue (`BACKEND_MACHINE_OPS` in `packages/protocol/src/backend.ts` only registers `machine.ping`). Instead, `space-ensure` is sent as a control message over the authenticated workspace tunnel WebSocket (`/v1/workspace-worker/connect`) handled by `connectWorkspace` → `WorkerSpaceEnsurer`, while Team GitHub App `clone` leases run over the worker socket's ephemeral Git channel (`EphemeralGitReceiver` → `workerGitResolver`), serialized with `WorkerSpaceEnsurer` per Space. Linking a root is an owner configuration action, separate from ordinary execution.

## Local state and recovery

Managed paths use hashes of the full backend/Space/folder identity. Each folder has its own cross-process directory lock. A contending request fails with `busy`; it never starts a second clone. The service releases the lock on ordinary completion or error. After a process crash, an operator must establish that no provisioning process is active before removing its stale lock under `locks/`; locks are never stolen on a timeout.

Clones have source metadata outside the repository. An existing checkout without matching metadata is refused. Managed directory, checkout and worktree symlink replacements are refused with `conflict`. A crash after clone completion but before metadata persistence can therefore require operator reconciliation rather than guessing ownership. This service uses the linked roots it is given and does not scan the disk; `WorkerSpaceEnsurer` has the folders of the owner's runs placed and linked before it (`WorkerSpaceFolders.placeForRun`).

The machine's Git installation and its credentials perform transfers. Nothing synchronizes working files between machines. Credentials and raw Git stderr are excluded from service errors. Local repository paths are supported for temporary fixtures; production adapters should supply the canonical authorized remote URL.

## Verification

Run `bun test apps/daemon/test/workspace-provisioning.test.ts --timeout 20000` from the repository root. The fixtures create local repositories under a temporary directory and use separate managed machine roots. They do not use the running application or existing user repositories.
