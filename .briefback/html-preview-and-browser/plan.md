# HTML Preview in Files & Open in Browser on Remote Machines

Feature task: `CLO-1327`

## Settled Decisions

- **HTML in Files tab**: Render `.html`, `.htm`, and `.xhtml` with a Source / Preview toggle in the editor tab strip (matching Markdown's Source / Rich and SVG's Source / Preview), defaulting to Preview when opened normally and switching to Source when opened with a line selection.
- **HTML sandbox**: Render inside Clowdy's existing `/preview-frame` (`getPreviewFramePath()`) with `sandbox="allow-scripts allow-forms"` so self-contained HTML prototypes with inline CSS/JS work interactively on desktop, remote, web, and mobile without network or app access; fall back to static `srcDoc` with `sandbox=""` if a host omits `previewFramePath`.
- **Open in Browser on remote machines**: Built-in Browser tab only (no external system browser action). Any daemon serves browsable project/worktree files (and their sibling relative assets) via a lazy, read-only loopback static preview server on an ephemeral `127.0.0.1` port (isolated from protected daemon ports). Remote desktop (`DeviceBrowserPage` over browser-tunnel) and web/mobile (`HostedBrowserPage` / `DeviceBrowserTabsPage`) open the returned loopback URL via `openOnBoundDevice`.
- **Remote Browser address bar**: Pasting a `file://` URL or absolute path into a remote Browser tab (`BrowserTab` with `device`, or `HostedBrowserPage`) resolves it within the active place when `filePreview` is supported and opens the preview URL, instead of failing with `Couldn't open a browser tab`.

## Shared Contracts

1. **Daemon route**:
   - `POST /v1/projects/:id/fs/preview`
   - JSON body: `{ folderId: string, workspaceId?: string, path: string }` (`path` is a non-empty safe relative POSIX path inside the place).
   - Access: standard project access (`placed`), non-owner Space members allowed (same scope as `fs/file`), strict `realpath` + `isBelow` confinement to `place.path`, rejects symlinks escaping root, directories, or missing files.
   - Response `200`: `{ url: string }` where `url` is `http://127.0.0.1:<port>/p/<token>/<encodedRelative>`.
2. **Protocol & Transport**:
   - `BACKEND_WORKSPACE_COMMAND_POLICY` op `fs-preview` (`POST ${P}/fs/preview`, JSON body validated with `{ folderId, workspaceId?, path }`).
   - `TransportCapabilities.filePreview?: boolean` (true for local/direct daemons and when `workspaceOperations` includes `'fs-preview'`).
   - `Transport.createFilePreview(projectId: ProjectId, place: { folderId: FolderId; workspaceId?: string }, path: string): Promise<{ url: string }>`.
3. **File manager preview hook**:
   - `FileManagerViewProps.previewFramePath?: string` passed down to `EditorArea` for rendering interactive sandboxed HTML previews.

## Stages

- [x] **Stage 1 (`CLO-1330`)**: Daemon static file preview server, `fs-preview` route, protocol policy, and `Transport.createFilePreview` + `filePreview` capability. Landed in `239dfa980`.
  - Owns: `packages/protocol/src/backendWorkspace.ts`, `packages/protocol/src/backendWorkspace.test.ts`, `apps/daemon/src/fs/previewServer.ts`, `apps/daemon/test/fs-preview.test.ts`, `apps/daemon/src/http/fs-routes.ts`, `apps/daemon/src/http/server.ts`, `apps/daemon/src/commands.ts`, `apps/daemon/src/index.ts`, `apps/daemon/test/backend-route-drift.test.ts`, `apps/daemon/test/actor-isolation.test.ts`, `packages/app/src/daemon/channelConfig.ts`, `packages/app/src/daemon/transport.ts`, `packages/app/src/daemon/httpTransport.ts`, `packages/app/src/daemon/fixtureTransport.ts`, `packages/app/src/daemon/transportParity.test.ts`.
- [x] **Stage 2 (`CLO-1329`)**: Interactive sandboxed HTML preview with Source / Preview toggle in `@clowdy/file-manager` and `FilesTab`. Landed in `e12e11ee6`.
  - Owns: `packages/file-manager/src/paths.ts`, `packages/file-manager/src/documents/TextDocument.ts`, `packages/file-manager/src/FileManager.ts`, `packages/file-manager/src/react/editor/EditorArea.tsx`, `packages/file-manager/src/react/editor/EditorArea.module.css`, `packages/file-manager/src/react/FileManagerView.tsx`, `packages/file-manager/specs/**`, `packages/app/src/features/files/FilesTab.tsx` (preview prop only), `packages/app/src/features/files/FileManagerView.test.tsx`.
- [x] **Stage 3 (`CLO-1328`, depends on `CLO-1330`, `CLO-1329`)**: Wire `Open in Browser` on remote machines across Files, `OpenWithMenu`, and `FileChip`, resolve pasted `file://` paths in remote Browser address bars, update `CHANGELOG.md`, run independent code review, visual review, and full verification. Landed in `9bd9d7728`.
  - Owns: `packages/app/src/features/browser/useOpenFileInBrowser.ts`, `packages/app/src/features/browser/useOpenFileInBrowser.test.tsx`, `packages/app/src/features/files/FilesTab.tsx`, `packages/app/src/features/files/openInMenuItems.tsx`, `packages/app/src/features/files/openInMenuItems.test.ts`, `packages/app/src/features/openWith/OpenWithMenu.tsx`, `packages/app/src/features/openWith/OpenWithMenu.test.tsx`, `packages/app/src/stream/markdown/FileChip.tsx`, `packages/app/src/stream/markdown/FileChip.test.tsx`, `packages/app/src/features/browser/BrowserTab.tsx`, `packages/app/src/features/browser/HostedBrowserPage.tsx`, `packages/app/src/features/browser/BrowserTab.test.tsx`, `CHANGELOG.md`.
