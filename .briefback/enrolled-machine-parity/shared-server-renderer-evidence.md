# Shared server renderer and protected preview action

2026-12-11, uncommitted renderer slice. Concurrent preview main/backend/protocol and Git dispatch work was preserved.

Removed RoutedServerCommands.tsx. TerminalCommandsContent and BrowserServers now use the same useServers hook, serversOf transport cache and existing ServerGridItem rows for native and selected scopes. The hook uses useWorkspaceTransport and canonical selected project/place; unavailable scope never falls back to root. ServersStore has a small action-permission callback so shared rows disable unavailable start/stop/open controls without per-surface row copies. Native store defaults and legacy remote-host behavior remain unchanged.

Selected actions use the shared facade/store for start/stop and the scope's exact terminal store for output. Output reloads the project then searches only the selected folder/worktree and terminal ID. Missing output never chooses or creates a local terminal. Native launch-file edits remain on the native action path; selected surfaces disable that action. Errors use normal shared action results/toasts. The old routed rendered test moved to TerminalCommands.workspace.test.tsx and now mounts the normal Terminal commands component.

Main published routedWorkspace.openPreview(requestId,name) -> Promise<{url}> on the board and in shared/routedWorkspace.ts. useRoutedWorkspace now supplies a request-bound openPreview closure with active/ended checks before/after the bridge call. The closure is excluded from retained draft identity so draft caching cannot retain preview bridge/session resources. The server open action requires chat-preview-http capability and this closure; it passes only configured name, never a caller URL. It accepts only main's protected clowdy-preview-<64 hex>.localhost origin and navigates through the browser bridge, never window.open or the server's remote localhost URL. Main/backend remain responsible for configured loopback/external-listener validation and connection lifetime.

Browser server listing is ready to use the same selected context; parent must enable routed Browser panel entry once protected main preview integration is ready. This slice does not change SidePanel's browser allowlist or general BrowserTab navigation policy. HTTP GET preview restrictions (including HTTPS, redirects, cookies and HMR limitations) belong to the current main/backend slice and are not claimed as full browser parity here.

Grouped affected checks:

- Desktop typecheck: exit 0
- Scoped Biome on renderer hook/store/composition/target/test changes: exit 0
- Locked Vitest TerminalCommands.test.tsx, TerminalCommands.workspace.test.tsx, BrowserServers.test.tsx, useServers.test.tsx, useRoutedWorkspace.test.tsx: exit 0, 53 tests across five files

Initial grouped run found an obsolete double-observer test wrapper and optional openPreview narrowing error; both were corrected before the final passing checks. Existing rendered tests cover canonical server controls and correct/missing scoped output. Protected preview browser navigation itself lacks a dedicated rendered test in this slice; main preview connection checks are owned by its implementation thread. No Electron, full suite, live host, restart, extra review, commit or PR.
