# Chat-scoped Files, Docs and Terminal seam

Implemented in the parent shared worktree on 2026-12-11. Assigned base: `a31fcff79`; shared checkout HEAD during final checks: `3ca42f77e7fe2025ffe9bd5eb30a38081e88919e`. Concurrent main/bridge changes were present and left untouched. This slice has no commit, bridge wiring, app restart or live host operation.

## Integration contract

`features/sidePanel/workspaceTarget.tsx` exports `ChatWorkspaceProvider` and `ChatWorkspaceTarget`. Later composition supplies a full-workspace-authorized target containing the transport, canonical worker project ID and Place, plus connection/backend/account/machine/Space/chat identity. It must remove the target (pass null or unmount the provider) on logout, revocation or loss of the binding. This renderer contract does not authorize a session or establish a new route.

No provider preserves the existing local stores and paths. A null target explicitly blocks access. A routed chat without a target also shows an unavailable state. This slice does not activate those panels from Shell or change navigation/global transport.

The existing FilesTab, Docs variant, file manager, TerminalTab and TerminalHost consume the scope. Each remote scope owns separate FilesStore and TerminalsStore instances even when worker IDs collide. Remote file tabs deliberately have no browser persistence, preventing local or cross-account restore/replay. Local persistence remains unchanged. Equivalent immutable targets retain the scope; changed identity, place or transport retires it. Frozen copies protect canonical place metadata from mutation.

Retiring a scope disposes managers/watches and terminal views/streams. Late terminal list/create results are dropped. Retired transport and filesystem handles reject new operations rather than falling back to the window transport. Native shell processes remain daemon-owned; disposing a scope detaches its view/stream and does not replay input or implicitly kill an existing process. StrictMode effect replay retains the active scope and final unmount disposes it.

Remote file clipboard, native open-with/browser/terminal menus, file-to-composer actions and drag mentions are disabled. Local folder Git reads are disabled for those file views. Remote terminal command menus, quote-to-local-composer and terminal browser links are disabled. Backend chat messaging remains on its existing actor-aware path; this seam never mounts a remote native chat composer.

## Verification

- Focused Vitest: 84 tests passed in five files, exit 0, 3.88 seconds: workspaceTarget, FilesTab, FilesStore, TerminalsStore and TerminalTab
- Desktop `bun run typecheck`: exit 0, renderer/main and scripts
- Scoped Biome check across all twelve owned files: exit 0
- `git diff --check`: exit 0

Tests added to the existing FilesTab and TerminalTab suites exercise the same panels against a separate injected fixture transport, canonical worktree Docs, target removal and local regression, without calling the local file/terminal transport. The new workspaceTarget suite covers identical IDs on distinct machines, disabled file clipboard, scope disposal, rejection of retired operations, stable equivalent target rendering and StrictMode lifecycle. Existing suites cover local file persistence and terminal operations.

The first focused run exposed a terminal reactivity regression after extracting the ready view; making that view an observer fixed it. Independent review found the misleading provisioning hint and scope identity/StrictMode lifecycle problems; both were fixed before the final passing run.

## Limits and follow-up

Actual main/backend binding injection, authorization lifecycle subscriptions, cross-tab target composition, Electron/xterm visual acceptance, real remote writes/shells and packaged platforms remain for integration. No full suite was run. Remote edited buffers are ephemeral for a target scope; integration should handle unsaved edits before changing or removing a target. Managed command/preview integration remains disabled for remote panels in this slice.
10af9788b59f122fb12fbda2e7bf4fa2e6580015261daefe9f4951efcd3950ef  apps/desktop/src/renderer/features/sidePanel/workspaceTarget.tsx
be94eba94918d20d32dbc50bd022300ac8b3973aafa61759c9d394cbb1280fcc  apps/desktop/src/renderer/features/sidePanel/workspaceTarget.test.tsx
7ce5f11ba7292213f719b272fa59720e8ecfbbc220eb1ae99926a524338b05e9  apps/desktop/src/renderer/features/files/FilesStore.ts
3fd59cb5b809e8b97e29c16d5ad3643fcf621cb4aa4ecfc4d39e073386e6e33f  apps/desktop/src/renderer/features/files/FilesTab.tsx
58cc7ae06965af15f971ddc1c1d486e71d2fa1ed806f341f54e8ef2b938352d2  apps/desktop/src/renderer/features/files/useFilesStore.ts
a75f9a9c9dfa32c365cf4fae4c0ca1abbca3bdb2c01d935e7a1a9dc748d25734  apps/desktop/src/renderer/features/files/FilesTab.test.tsx
30e3ff5c2fe03593cf7378552a750cb9cd5d8b3689c37a8fdcf3d84a9725f565  apps/desktop/src/renderer/features/terminal/useTerminalsStore.ts
997c60b949a62197557c6f2c26d8711b429bae23d9247fd802e3296099612ae7  apps/desktop/src/renderer/features/terminal/TerminalTab.tsx
ed4a312a23895169d945c185268842119cba3a5f71a827c27ea998a00c80e6ee  apps/desktop/src/renderer/features/terminal/TerminalHost.tsx
1f4841537d0b40a96ae939a9787dcdb7a97795d9ba2fb8979a05f3318b06d4f7  apps/desktop/src/renderer/features/terminal/TerminalView.ts
cc31ed54b672f701f75fbb14d05ea0ad25b556328eaba8860a998eeb42c5aa25  apps/desktop/src/renderer/features/terminal/TerminalsStore.ts
f00a65d7980315597cbdd173634126a7f8671438b3da6937db6af7d33323367d  apps/desktop/src/renderer/features/terminal/TerminalTab.test.tsx

## Dirty-buffer preservation follow-up (2026-12-11)

The earlier ephemeral-buffer limitation is superseded. Remote scope disposal now detaches dirty text drafts into memory, retaining path, original base text/version, line endings and conflict/deletion state. Clean file contents are not cached. No draft contents are written to browser storage or disk. Files and Docs retain separate draft entries.

Cache keys include authenticated connection/backend/account/machine/Space and canonical worker project/Place, excluding chat ID so chats sharing the same authorized worktree recover the same edits. Each replacement scope still creates fresh managers, watches and terminal streams with a fresh transport. Restoring a draft first opens its file through that authorized transport. A changed version or base text marks a conflict; ordinary Save refuses an already-conflicted draft. Only explicit conflict resolution can overwrite. Missing/unreadable files retain the draft as conflicted text. There is no automatic save or input replay. Partial restoration merges current dirty edits with drafts still waiting to load before retirement.

Integration APIs in `features/sidePanel/workspaceTarget.tsx`:

- `ChatWorkspaceProvider` accepts `target: ChatWorkspaceTarget | null | undefined`: undefined preserves local context, null blocks remote access, a target enables its authorized scope. Local and unavailable states have distinct memo identities
- `purgeRemoteFileDrafts({ connectionId, backendId, accountId, machineId?, spaceId?, projectId?, place? })`: call on confirmed revocation, logout/account transition or permanent removal. It deletes matching cached drafts, retires matching active scopes/transports and changes mounted provider context to unavailable. Do not call for an ordinary chat switch or transient offline state; pass null while unavailable, then a freshly authorized matching target on reconnect

The detached cache holds no transports or credentials. Live-scope registration uses weak references. Empty cache entries are not retained. Closing/reloading the app loses these memory-only drafts; no disk recovery is claimed. Authorization lifecycle wiring remains the parent's responsibility.

Final follow-up checks on shared HEAD `ec5400a2f723faf3144b8dace6f9a9435dab21d4` plus owned uncommitted changes:

- Desktop focused workspaceTarget/FilesStore/FilesTab suites: 36 tests passed, exit 0
- File-manager text-document suite: 20 tests passed, exit 0
- Desktop typecheck and file-manager typecheck: exit 0
- Scoped Biome (six owned source/test files) and diff whitespace check: exit 0

Coverage includes remote draft reconnect, changed-disk conflict and rejected ordinary save, machine isolation, authenticated purge, local/unavailable transitions and existing local editor persistence. Independent review found a partial-hydration loss case; disposal now merges visible dirty buffers with unhydrated cached drafts. No live machine, Electron acceptance or full suite was run; no commits or restarts were made.
