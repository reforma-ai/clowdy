# Missing-worktree binding status in desktop

Implemented against a2147d777, 2026-12-11, uncommitted. Concurrent backend worktree-removal work was preserved.

Main uses negotiated chat-binding-status GET binding/status, with original GET binding on legacy peers. A new parser validates/picks only canonical fields from rich missing-worktree descriptors, including exact folder/workspace association. Permission/I/O unavailable is not converted to missing-worktree. Rich missing status carries only verified machine/path metadata into the existing unavailable result; no adapter credentials or usable target are published. Revocation clears location metadata.

The existing panel shows “Missing on disk” only for verified missing-worktree. It retains canonical location and chat selection, offers Retry, and withdraws workspace transport/preview state. Permission/I/O results show “The worktree could not be checked” with access/filesystem guidance. Ambiguous legacy missing keeps its generic unavailable label. Main stops the active context and protected preview connection before reporting an unavailable binding.

Added an optional, request-ID-bound check IPC to revalidate the already-authorized selection. Main coalesces in-flight checks; old request IDs do nothing. Renderer triggers it on focus/visible transitions and relevant selected-transport 404/409/503 errors. It performs no interval polling. Ready-but-remapped metadata withdraws the old scope as not_ready for rebind rather than continuing against stale identities. Check closures are excluded from retained file-draft identity. Retry opens a new request with the same selected chat.

Detection limit: disappearance while the window remains focused, with no failed workspace operation or visibility/focus transition, is not detected immediately. Some server/Git surfaces already refresh their reads; their relevant failures request canonical revalidation rather than inferring filesystem absence. This avoids labeling permission/network errors as broken directories. Files/Terminal requests bypassing the selected facade rely on focus/visibility revalidation in this slice.

Checks:

- Locked workspaceService.test.ts + useRoutedWorkspace.test.tsx + SidePanel.test.tsx: exit 0, 89 tests in three files
- New main tests cover rich missing-worktree vs unavailable revalidation, canonical location, preview refusal after withdrawal and legacy route negotiation
- New renderer test covers first-open missing-worktree location, no target, Retry, focus-triggered check and unavailable target withdrawal
- Scoped Biome on changed main/shared/preload/renderer/tests: exit 0
- Desktop typecheck passed during implementation after the status-title correction. Final typecheck exits 1 on concurrent apps/daemon/src/backend/chats.ts importing missing ./worktreeRemovals; no owned-file diagnostic. The backend file was left untouched and the blocker posted to coordination board

Initial tests exposed a fixture advertising the new operation while only serving legacy binding, plus revoked status carrying obsolete location. Updated fixture negotiation/routes and removed revoked location before final pass. No Electron, full suite, live host, restart, review pass, commit or PR. Native-view disappearance and real filesystem restore/retry were not exercised end to end. Worktree removal UI remains dependent on its separate backend contract.
