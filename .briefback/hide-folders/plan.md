# Per-device hidden folders and sidebar bottom bar

Epic: `CLO-974`

## Settled decisions

- **Per-device storage**: Hidden folders are stored locally in `localStorage` (`clowdy:hidden-folders`), keyed by space (`#spaceKeysOf`), device (`local` or `deviceOrderKeys`), and folder (`folderId` / `backendFolderId`), so hiding a folder on one device leaves other devices untouched and works in organization Spaces where the user is not an admin.
- **Edit folders UI**: Inside `SpaceFoldersEditor`, each row's `⋯` menu (`SpaceFolderMenu`) has a **Hide folder** `MenuItem` with an inline `Switch` (`shouldCloseOnSelect={false}`), and when hidden on the selected device, the leading `Folder` icon in `FolderRow` becomes `EyeOff`.
- **Sidebar folder menu**: `WorktreeCardMenu` (when `card.main && !project.project.personal`) adds **Hide folder** (`EyeOff`) at the bottom, showing an undoable toast (`hideFolder` / `setFolderHidden`).
- **Hiding behavior**: Hidden folders and all their chats/drafts/cards are completely removed from the main `AgentList` across all layouts (`simple`, `folder`, `worktree`), and an activity `StatusDot` appears on the bottom **Hidden** button whenever any chat/thread/subagent inside a hidden folder is working, waiting for the user, failed, blocked, queued, or has an unseen completion.
- **Bottom sidebar bar**: `ProjectSidebar` renders a 3-column footer bar (`1fr auto 1fr`) containing:
  - Left: **Hidden folders** icon button (`EyeOff` + activity dot, visible only when the current Space has hidden folders), opening a `Popover` grouped by device (when multi-device) with each hidden folder, an inline unhide (`Eye`) button, and the folder's open chats below it.
  - Center: `ProjectDots` when `spaceSwitcher.mode === 'selector'` and 2+ Spaces are shown.
  - Right: **Archived chats** icon button (`Archive`), opening `SpaceArchivePopover` (`placement="top end"`).
  - Always compact icon-only buttons with tooltips, both when `ProjectDots` is shown and when it is off.

## Stages

- [x] Stage 1 (`CLO-978`): Store and i18n for per-device hidden folders
  - Files: `packages/app/src/stores/hiddenFolders.ts`, `packages/app/src/stores/RootStore.ts`, `packages/i18n/messages/desktop/{en,es,ru}.json` (+ `bun run build` in `packages/i18n`)
- [x] Stage 2 (`CLO-976`): Hide folder toggle and `EyeOff` icon in Edit folders
  - Files: `packages/app/src/shell/FolderRow.tsx`, `packages/app/src/shell/FolderList.tsx`, `packages/app/src/features/spaceFolders/SpaceFolderRow.tsx`, `packages/app/src/features/settings/projects/SpaceFoldersEditor.tsx`
- [x] Stage 3 (`CLO-975`): Sidebar hiding, folder menu, and bottom Hidden/Archive buttons
  - Files: `packages/app/src/features/agents/hiddenFoldersView.ts`, `packages/app/src/features/agents/AgentList.tsx`, `packages/app/src/features/agents/WorktreeCardHeader.tsx`, `packages/app/src/features/agents/ProjectSidebar.tsx`, `packages/app/src/features/agents/ProjectSidebar.module.css`, `packages/app/src/features/agents/ProjectDots.module.css`, `packages/app/src/features/agents/HiddenFoldersPopover.tsx`, `packages/app/src/features/agents/HiddenFoldersPopover.module.css`
- [x] Stage 4 (`CLO-977`): Unit tests, visual screenshot verification, and independent code review
  - Checks: Vitest suites (`hiddenFolders.test.ts`, `HiddenFolders.test.tsx`, `SpaceFoldersDialog.test.tsx`, `ProjectsPage.test.tsx`, `AgentListWorking.test.tsx`, `SpaceSwitcher.test.tsx`, `RootStore.test.ts` — 198/198 passed), `packages/i18n` `typecheck` & `lint`, `packages/app` `typecheck` (0 errors in touched files), `biome check` across 19 touched files, hidden Electron screenshot check on port 5311, independent `review` thread (`cht_01MATWNGH95JFY6RH42TVG5YR4`) + all 7 findings resolved.
- [x] Stage 5 (`CLO-983`, depends on `CLO-977`): Commit verified work and merge `next` into `clowdy/dev`
  - Committed verified changes (`2b3f80e86`), merged `origin/next` (`b80a27a85`) into `clowdy/dev`, aligned device headers in `HiddenFoldersPopover` with `DeviceIcon`, rebuilt `@clowdy/i18n`, and re-verified typecheck/lint/tests.
