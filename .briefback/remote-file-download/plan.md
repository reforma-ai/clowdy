# Remote File Download in Menus

- Feature task: `CLO-1311`
- Stage 1 (Protocol, Daemon, Transport): `CLO-1313`
- Stage 2 (Download helper, Files/Docs, FileChip, OpenWithMenu): `CLO-1312`
- Stage 3 (Outputs panel, Lightbox, i18n): `CLO-1314`

## Settled Decisions

1. **Allowed files:** Project/worktree files (all authorized callers via existing `fs/file`) plus owner-only files inside the machine owner's home directory (`homedir()`) and system temp directories (`tmpdir()`, `/tmp` on non-win32) via a new `ownerOnly` `path-file` route and owner-scoped remote `path-resolve`. Non-owner Space members remain strictly confined to `place.path`.
2. **Visibility:** Show Download only when the target filesystem is not local (`!transport.capabilities.localFilesystem`), covering mobile, web, and remote devices on desktop. Local desktop folders omit Download.
3. **UI rule:** Menu items only across every surface. Never add exposed, always-visible Download buttons on toolbars, rows, or previews.
4. **Surfaces:**
   - Files and Docs tab (tree row menus and open file tab context menus)
   - Chat file links (`FileChip` for inside and outside files) and Changes/Diff (`OpenWithMenu` / `PathMenu`)
   - Chat Info panel Outputs (row context menu for files and images)
   - Image Lightbox (image context menu on right-click and long-press)

## Stages

### Stage 1 (`CLO-1313`) — Protocol, Daemon, Transport

- [x] `packages/protocol/src/backendWorkspace.ts`: add `homePath` validator; allow `placePath || absolutePath || homePath` on `path-resolve` and add `ownerOnly: true` operation `path-file` (`GET /v1/projects/:id/path/file`). Update `backendWorkspace.test.ts`.
- [x] `apps/daemon/src/fs/resolve-path.ts`, `apps/daemon/src/fs/content.ts`, `apps/daemon/src/http/fs-routes.ts`:
  - Support `allowedRoots` in `resolveWrittenPath`; keep `!actor.owner` strictly confined to `place.path`; scope remote owner (`actor.owner && workerScope`) to `[place.path, homedir(), tmpdir(), /tmp]` (skipping any degenerate filesystem root).
  - Add `GET /v1/projects/:id/path/file` enforcing `assertMachineOwner`, `realpath` containment within allowed roots, `O_NOFOLLOW | O_NONBLOCK`, `stat.isFile()`, and `MAX_FS_FILE_BYTES`.
  - Add daemon tests in `apps/daemon/test/resolve-path.test.ts`.
- [x] `packages/app/src/daemon/{channelConfig.ts,transport.ts,httpTransport.ts,fixtureTransport.ts}`:
  - Expose `capabilities.pathFile` and `getFileAtPath(projectId, place, path, signal?)`.
  - Add transport tests.

### Stage 2 (`CLO-1312`, depends on `CLO-1313`) — Shared Helper, Files/Docs, FileChip, OpenWithMenu

- [x] `packages/app/src/features/files/downloadFile.ts`: shared remote download helpers (`canDownloadRemoteFile`, `canDownloadOutsidePath`, `downloadPlaceFile`, `downloadOutsideFile`, `downloadBlobFile`) backed by `saveFile`, delayed progress toast, and error toast.
- [x] `packages/app/src/features/openWith/{openTarget.ts,OpenWithMenu.tsx}`: add `'download'` action (`<ArrowDown />`, file-only) to `openActions` and `OpenWithMenu` when `!localFilesystem`.
- [x] `packages/app/src/features/files/{openInMenuItems.tsx,FilesTab.tsx}`: pass `download` to `openInMenuItems` for remote transports so Files and Docs tree menus and tab context menus show Download.
- [x] `packages/app/src/stream/markdown/FileChip.tsx`: pass `download` into `OutsideMenu` when `canDownloadOutsidePath(transport)`.
- [x] Focused tests for `downloadFile`, `openTarget`, `OpenWithMenu`, `openInMenuItems`, and `FileChip`.

### Stage 3 (`CLO-1314`, depends on `CLO-1312`) — Outputs Panel & Lightbox

- [x] `packages/i18n/messages/common/{en,es,ru}.json`: add `common_download` and rebuild `@clowdy/i18n`.
- [x] `packages/components/src/Lightbox/{Lightbox.tsx,Lightbox.module.css,Lightbox.test.tsx}`: add optional `onDownload` on `LightboxProps` / `LightboxImage` (propagated via `LightboxHost`) with a context menu on the image stage (`useContextMenu`, right-click + long-press, zero visible buttons).
- [x] `packages/app/src/features/chats/SummaryOutputs.tsx` (+ `SummaryOutputs.test.tsx`): add `useRowContextMenu` for file and image outputs (Download on remote transports + Remove on own outputs) and wire `Lightbox` `onDownload`.
- [x] Wire `Lightbox` `onDownload` in `StreamView.tsx` (`LightboxHost`) when `!localFilesystem`, and allow `blob:` in web `connect-src` CSP (`apps/daemon/src/backend/web.ts`).

## Landed

- `f52dafad1` — `feat(app): add remote file download in menus and owner path-file route` (on `next`, pushed to `origin/next`).

## Verification & Delivery

- Focused Vitest suites in `packages/protocol`, `packages/components`, `packages/app`, and Bun tests in `apps/daemon`.
- Biome lint and TypeScript typecheck on touched packages.
- Independent `review` thread on the complete diff.
- Commit our paths on `next`, push `origin/next`, and update the open `next -> main` PR.
