# Sidebar, new chat and stream: local and remote device differences

Audit of `packages/app/src/features/agents`, `features/chats`, `stream`, `features/quickSearch` and `shell/shellCommands.ts` at `46cfadc0f`. Everything here comes from reading the code. Nothing was run and no app was driven. Draft routing findings from [the earlier parity audit](https://github.com/reforma-ai/clowdy/tree/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/device-parity-audit) are not repeated.

Paths are relative to `packages/app/src` unless they start with another folder. "Local" is this computer's daemon. "Device" is an enrolled daemon. "Web" is `cloudOnly`. Sizes: S is a few lines in one place, M is several files, L needs its own stage.

## Summary

Most views already take a transport and a project state, so they work on any daemon. The differences come from four sources:

1. The new-chat page decides what a device can run from the folders of **this computer** (B1, B2, B4).
2. Some entry points read the Space's own project state instead of the device's (B3, B5, B8). That state is this computer's project, or an empty shell when the Space is not on this computer.
3. Folder setup marks were limited to this computer in `c0322c8da`, before folders could be edited on devices (B6).
4. Local data arrives through one set of hooks and props and device data through another (S1, S2). They differ in refresh timing (B7).

## Behavior bugs

### B1. A folder without a Git remote cannot be used on a device that has it

- **Where:** `features/agents/Screen.tsx:193-213` (`remoteNoGitIds`, `disableRemoteReason`), `Screen.tsx:277`, `Screen.tsx:299-309`, `features/agents/DraftFolderSelect.tsx:60,87,94,114`, `features/agents/DraftMachineSelect.tsx:77,84`.
- **Local:** any folder can be picked.
- **Device:** a folder with no Git remote is disabled with "No git remote, runs on this computer only". If no folder of the Space has a remote, the whole device is disabled with "Needs a folder with a git remote". Neither check looks at `choice.binding`, so a folder already on the device is refused too. When such a folder is selected and the user switches device, `resolveTarget` silently moves the draft to the first folder that has a remote.
- **Scenario:** the Space has `notes`, with no remote. The user adds it on Docker 1 in Space folder settings, which `49c6fa6f0` made possible. The sidebar shows `notes` under Docker 1 and its New chat button works. The folder menu of the same new chat says it runs on this computer only.
- **Fix:** a remote is needed only to **clone** a folder. Disable a folder only when it is absent from the chosen device and has no remote. Disable a device only when it has no folder of the Space and nothing can be cloned. `resolveTarget` should prefer the selected folder if the device has it. `unprovisionedIds` in `DraftChat.tsx:491-501` already computes "absent". Change the copy: "runs on this computer only" is untrue once another device can hold the folder.
- **Size/risk:** M, low to medium. `EnrolledSpace.test.tsx:1206` fixes the current behavior of the selectors without passing `unprovisionedIds`, so it needs updating.
- **Confidence:** high. The rule is deliberate for cloning (`3522e1c1a`, `f8b746732`) and predates adding folders on devices.

### B2. The new-chat folder menu lists this computer's folders even when a device is chosen

- **Where:** `Screen.tsx:1095-1099` (`spaceFolders`), `DraftChat.tsx:467-490`, `DraftFolderSelect.tsx:53-59`.
- **Local:** the menu lists the folders of the selected daemon.
- **Device:** if the Space has any folder on this computer, the menu lists those and never adds folders that only the device has. With one local folder the menu is hidden, even if the device has three. If the draft targets a device-only folder, `selectedMenuFolder` falls back to a folder outside the list, `findIndex` returns -1, and the chip shows the **first** folder's name.
- **Scenario:** the user took `api` out of the Space on this computer and kept it on Docker 1. New chat on the `api` group under Docker 1 opens a draft in `api`, but the chip says `web`. The message goes to `api`.
- **Fix:** build one list for the chosen device: its own folders plus Space catalog folders it does not have, marked "Not cloned on this machine yet". Use it for local too, where a missing catalog folder is currently not offered.
- **Size/risk:** M, medium. Folders are matched across daemons by display name; `resolveBackendFolderId` and `spaceFolderBindings` are the better identity.
- **Confidence:** high on the code path. The case needs a folder present on the device and absent here. `SpacePlacement` normally gives every catalog folder a place here, so removal on this computer is the main way to reach it.

### B3. Cmd+N opens a local draft while the open chat is on a device

- **Where:** `shell/shellCommands.ts:280-299`; compare the New chat button, `AgentList.tsx:2024-2035`. `features/browser/BrowserLinks.tsx:89` uses the same function.
- **Local:** Cmd+N and the button both open a draft beside the open chat.
- **Device:** the button uses `activeBinding` and stays on the device. Cmd+N takes the device path only for a Space that is not on this computer, or when a device checkout page is open. Otherwise it calls `openNewChat(root.selectedProject, ui)` with no daemon. `resolveSelection` cannot find the device's chat in the local state and falls back to the first local chat, so the draft takes that unrelated chat's folder. With the "current worktree" default it also takes its worktree.
- **Scenario:** the Space is on this computer and on Docker 1. The user reads a Docker 1 chat and presses Cmd+N. The draft is on this computer, possibly in another chat's worktree.
- **Fix:** one `startNewChat(root)` for the button, the key and the browser, always taking the place from the active binding. A device that is not connected should give a draft pinned to it, as the button does.
- **Size/risk:** S, low.
- **Confidence:** high.

### B4. Switching the draft back to this computer loses the chosen folder

- **Where:** `Screen.tsx:299-309` (`pickedFolder` is `undefined` for local), `Screen.tsx:341-343` (`setDraftFolder` is skipped when the target is local), `stores/UiStore.ts:1268-1282` (`setDraftDaemon` clears the folder).
- **Device:** the folder is matched by name and kept.
- **Local:** the draft always goes to the main folder.
- **Scenario:** a draft is in `api` on this computer. The user picks Docker 1 (`api` stays), then This Mac. The draft is now in `web`, the main folder. The chip does change, but nothing announces it.
- **Fix:** resolve the folder the same way for every target and call `setDraftFolder` unconditionally.
- **Size/risk:** S, low. Falls out of B1 and B2 if `handlePickMachine` is rewritten around one target.
- **Confidence:** high.

### B5. "Archived chats" in the Space menu is empty when the chats are on a device

- **Where:** `features/agents/ProjectMenu.tsx:37,45,147`, `features/agents/SpaceSwitcher.tsx:44-45`, `features/agents/ProjectSidebar.tsx:348-361`.
- **Now:** there are three entries to one archive, with three sources:
  - The Space menu reads the Space's own state. That is this computer's chats, or nothing when the Space is not on this computer, since a `backendOnly` state holds no chats.
  - The Space switcher's context menu does the same, but hides the item for shared Spaces.
  - The footer button reads the active device's state and works.
- **Scenario:** on the web, Space menu > Archived chats always says there are none, while the footer button beside it lists them. On the desktop with two devices, the menu never shows the device's archive, and the footer shows only the device of the open chat.
- **Fix:** one `spaceArchive(root, projectId)` that collects archived chats of every loaded binding, grouped by device when there is more than one. `AgentList.tsx:668-683` and `:896-905` already build this per device. `ArchiveList` rows need the project state and transport of their own device.
- **Size/risk:** M, low. A smaller first step is to make all three use the footer's source.
- **Confidence:** high.

### B6. A folder that is not cloned on a device looks ready in the sidebar

- **Where:** `AgentList.tsx:844-854` (`needsSetup`), `AgentList.tsx:1440-1442`, `features/agents/WorktreeCardHeader.tsx:110-115`.
- **Local:** the folder is marked, shows a spinner while cloning, and a click opens the folders window.
- **Device:** no mark, no spinner, and "No chats" below it. A click opens the checkout page, which does say "not cloned" and offers Clone. The simple list has no row for the folder at all. A folder that is gone and cannot be cloned is dimmed, but its click also opens the checkout page.
- **Scenario:** the user starts a clone on Docker 1 and closes the window. The sidebar shows nothing for the next ten minutes, while the same clone here shows a spinner.
- **Fix:** remove both `isLocal` gates. The data is already there: `infoByDaemon` holds the device's `setup`, and `useFolderSetupState` and `spaceClones` are keyed by transport and project. Pass `initialDaemonId` at line 1441, or the window opens on this computer. The simple list's `setup` key at line 1018 uses only the folder ID; add the daemon.
- **Size/risk:** S to M, low.
- **Confidence:** high. The gate is explicit in `c0322c8da` ("only folders of this computer are marked"). It was sensible then, because the window could not clone on a device. `49c6fa6f0` removed that reason.

### B7. Branch and pull request marks go stale on a device while the window stays focused

- **Where:** `features/agents/useSpaceBindingsData.ts:153-202`; compare `features/settings/projects/useProjectsInfo.ts:12,162-178`, used from `Screen.tsx:171-176`.
- **Local:** project info is read on focus, after a Git change, and every 60 seconds.
- **Device:** on focus and after a Git change only.
- **Scenario:** the user runs `git switch` in the app's terminal on Docker 1 without leaving the window. The folder's pull request badge and the branch used by chat rows stay on the old branch until refocus or until an agent turn ends. Here they catch up within a minute.
- **Fix:** covered by S1. If done alone, add the same timer to the device hook.
- **Size/risk:** S, low. It adds one small request per device per minute, so skip it while the window is hidden or the device is not connected.
- **Confidence:** high on the timers. Medium on how visible it is, since an open Changes tab or card reads its own Git status.

### B8. Reopening a browser tab is off for a Space that is only on a device

- **Where:** `shell/shellCommands.ts:139`, and `features/browser/BrowserLinks.tsx:68` outside this area.
- **Local:** Cmd+Shift+T reopens the tab. A new-chat key pressed inside a page works.
- **Device:** both are off when the Space is not on this computer. The panel's Browser tab does open there (`SidePanel.tsx:179`), and the neighboring commands use `hasActivePlace`.
- **Scenario:** on the desktop, a Space lives only on Docker 1. The user closes a browser tab and Cmd+Shift+T does nothing.
- **Fix:** use `hasActivePlace` in both. `BrowserLinks.tsx:95` has the same check for agent browser control; the browser audit should decide that one.
- **Size/risk:** S, low.
- **Confidence:** medium to high. The gates are clear; the handler's behavior for such a Space was not run.

### B9. On the web, the place chip under a chat has no menu

- **Where:** `features/agents/ChatFolder.tsx:67-76`.
- **Desktop:** the chip opens a menu with New chat here, Move chat, Open in Files, Open in Terminal, Copy path and Remove worktree. This includes chats on a device.
- **Web:** the chip is static text, because `canOpenPaths()` is false without the desktop bridge. That bridge matters only for the "Open in…" group. The sidebar card menu uses the same `OpenWithMenu` on the web without this gate.
- **Scenario:** the same Docker 1 chat can be moved to another worktree from its chip on the desktop. On the web it cannot.
- **Fix:** drop the early return. `OpenInSubmenu` already hides itself when it has no actions.
- **Size/risk:** S, low. `openActions` adds editor and file manager items only when `useOpenApps` finds programs, which it never does without the bridge.
- **Confidence:** high that the menu is absent. Medium that nothing else depends on it.

### B10. One failed local read hides every device of the Space

- **Where:** `shell/Shell.tsx:156-158`; compare `Screen.tsx:849-854,1004-1014` and `hiddenFoldersView.ts:114`.
- **Local:** if this computer's project state is loading or failed, the whole screen becomes a loader or an error page.
- **Device:** a failed state removes only that device's section, and other devices stay usable.
- **Scenario:** the local snapshot of a Space fails to load. Chats on Docker 1 cannot be opened from that Space until Retry succeeds.
- **Fix:** show the full-window state only when no binding is ready. Otherwise treat the local binding as one failed device. `loadedProjectBindings` should then use one readiness rule for all bindings.
- **Size/risk:** M, medium. It changes startup, and line 818 of `Screen.tsx` relies on the same assumption.
- **Confidence:** high on the code, low on how often it happens.

### B11. A connected device whose Space failed to load is called offline

- **Where:** `Screen.tsx:1004-1014` and `Screen.tsx:871-877`.
- **Local:** the error page shows the real message.
- **Device:** the title is "This remote machine is offline" although `status` is `connected`; the real error is only in the description.
- **Fix:** use a "Couldn't load this Space on {name}" title for this state and name the device in both. The offline title does not name it either.
- **Size/risk:** S, low. Needs one new message.
- **Confidence:** high.

### B12. A missing folder can be located here, not on a device

- **Where:** `features/openWith/useFolderRepair.ts:31-40`, shown by `WorktreeCardHeader.tsx:440`, `ChatFolder.tsx:44` and `CheckoutOverview.tsx:104`.
- **Local:** the menu offers Clone, Locate and Remove from Space.
- **Device:** no Locate. On the web, no Remove either, since both need the desktop dialog bridge.
- **Scenario:** a folder was moved on Docker 1. Its sidebar menu offers nothing to fix the path. Space folder settings can now do it.
- **Fix:** use `folderPicker` from `features/spaceFolders/SpaceFolders.tsx:94-105`, which already opens the system dialog here and the browse dialog on a device. Remove does not need a dialog. At minimum, open the folders window on that device.
- **Size/risk:** M, medium. `locateFolder` was not traced for a device's Space folder; it may need `SpaceFolderSetup.choosePath`.
- **Confidence:** medium.

### B13. The sidebar swipe preview lacks device details

- **Where:** `features/agents/ProjectSidebar.tsx:46-99,287-310`.
- **Local:** the neighboring Space's preview gets worktrees and folder info.
- **Device:** `Preview` passes `bindings` but no per-device maps, so device cards have no Git worktrees, missing marks or pull request branches until the swipe ends.
- **Fix:** covered by S1 and S2.
- **Size/risk:** S after S1. Cosmetic.
- **Confidence:** high on the code; the visible jump was not observed.

## Pure simplification

### S1. Read every binding with one hook

`Screen.tsx:63-64,171-177,214-236` reads local data with `useSidebarWorktrees` and `useProjectsInfo` and device data with `useEnrolledBindingsData`, then merges them into maps keyed by daemon. Both already use the same caches (`worktreeCache`, `projectsInfoOf`) and the same token helpers. The device hook is a multi-binding copy of the local one.

Rename it `useSpaceBindingsData`, drop the `!binding.isLocal` filter at line 34, add the 60-second refresh, and return `missingByDaemon`. Then `useSidebarWorktrees` can go; `ProjectSidebar` would call the new hook for its neighbors. Keep one thing from `useProjectsInfo`: on focus it refreshes all local projects, and `ProjectSidebar` uses that map for neighboring Spaces.

Fixes B7 and helps B13. Size M, medium risk: the web defers these reads (`CloudOnlyMode.test.tsx:812`), so keep the `enabled` flags. Confidence high.

### S2. Drop the single-daemon props of `AgentList`

`missing`, `projectInfo`, `sidebarWorktrees` and `unsettledWorkspaces` duplicate the maps. They cause the repeated `binding.isLocal ? (map.get(id) ?? prop) : map.get(id)` at `AgentList.tsx:327,571,574,577,580,752,847,1481,1762,1870`. `Screen` already fills the maps for local (`Screen.tsx:218-224`), so only `ProjectSidebar`'s preview and tests need the props.

Pass one `dataOf(daemonId)` and always pass `bindings`. `fallbackBinding` is also built twice (`AgentList.tsx:310`, `hiddenFoldersView.ts:190`); `projectBindings` already returns the local binding. Size M, low risk, mostly test edits. Confidence high.

### S3. Store a daemon ID instead of `null` for this computer

`isLocal ? null : daemonId`, or a comparison with `primaryId`, appears about 16 times: `AgentList.tsx:1186,1191,1390,1396,1486,2034`, `Screen.tsx:279,395`, `WorktreeCardHeader.tsx:205`, `HiddenFoldersPopover.tsx:153`, `ChatFolder.tsx:115`, `SummaryEnvironment.tsx:59`, `handoff.ts:144`, `Composer.tsx:1357`, `shellCommands.ts:294,347-352`.

`null` also means "no device chosen" in `activePlaceBinding` (`stores/RootStore.ts:3136-3139`), which then picks **any** ready device. So a draft meant for this computer can resolve to a device if the local binding is not ready. That should be confirmed separately, because it touches the rule of never falling back to another device.

First step: one `placeDaemonId(binding)` helper (S). Full step: save the real ID in drafts and checkouts, with `null` only for "not chosen" (L, since saved drafts need a migration). Confidence high on duplication, medium on the fallback.

### S4. Split `handlePickMachine` out of `Screen`

`Screen.tsx:271-552` is about 280 lines with local branches at 277, 279, 300, 316, 352, 395-398 and 415. Folder matching runs twice in it. A `draftTargetFor(device)` returning the device's folder list, the resolved folder and what is missing would replace it and settle B1, B2 and B4 together. Size L, medium risk, well covered by `EnrolledSpace.test.tsx`. Confidence high.

### S5. Small duplications

- `DraftMachineSelect.tsx:24-26` and `Screen.tsx:352` choose `thisComputerName()` for local. `choice.name` already holds it (`RootStore.ts:3000`). S.
- `Composer.tsx:590-604` skips the "can this device be configured" check for local. `availableCreateMachines` already lists this computer, so one check may do. Confirm `primaryId` for a window opened on a remote environment. S.
- Retry is "Try again" on the web and "Retry" on the desktop at `Screen.tsx:1070`, while `DraftChat.tsx:88` uses "Try again" for both. Use one. S.
- Device headers: the hidden-folders popover shows This Mac's header when another device is listed (`HiddenFoldersPopover.tsx:125`), but the chat list never shows it (`AgentList.tsx:843`). Use one helper after the product decision below. S.

## Product decisions

- **Personal Space on devices.** On the desktop it is "on this computer only" (`Screen.tsx:206-208`). On the web the same Space can be started on a device (`58ddbcd254`). A device linked that way appears in the desktop sidebar, where its group's New chat works but the picker refuses it. Either allow linked devices on the desktop or explain the rule. Confidence medium: links for the personal Space were not checked on a live account.
- **A header for this computer.** With several devices, only the others get a header, so local chats sit unlabeled above them. A test fixes this (`EnrolledSpace.test.tsx:598,705`). If all devices are equal, show This Mac too when there is more than one.

## Judged legitimate

- `Screen.tsx:565-566` auto-prepares a device on the web only. The desktop must never approve a clone by itself, as its comment and the test at `EnrolledSpace.test.tsx:204` say.
- `Screen.tsx:90-107,784-793` pins an unavailable device and never falls back.
- `Screen.tsx:209-210` disables devices for a Space no backend knows. They cannot be linked.
- `shellCommands.ts:309` and `openQuickSearch.ts:38-39` do nothing for a device that is not connected.
- `useSpaceBindingsData.ts:98,178` skips reads for offline and revoked devices.
- `WorktreeCardHeader.tsx:165-179` waits for a connected device before observing terminals.
- `WorktreeCardHeader.tsx:212-214` scopes worktree names by Space and machine for devices, so they survive a changed connection ID.
- `AgentList.tsx:467-472` hides drafts of removed devices and of paused connections.
- `AgentList.tsx:907-915` drops an empty device section, while this computer always stays. This follows the tested rule for devices with no rows.
- `AgentList.tsx:1131` leaves this computer out of the "Syncing with devices" card. It was removed on purpose (`c24e436cc`) and has no connection to sync.
- `AgentList.tsx:1149-1152,2057-2063` words the empty state around setting folders up here, which the web cannot do.
- `FirstDevice.tsx` is web only. The desktop always has a device.
- `hiddenFoldersView.ts:85` sorts this computer first. Order only.
- `WorkspaceChips.tsx:105-113` "Local" and "Remote" are Git branch kinds, not devices.
- `pastedFiles.ts:75` skips local clipboard paths for a device.
- `BrowserSitePreview.tsx:41-52` does not open a device's `localhost` as this computer's.
- `FileChip.tsx:58-62` sends workspace-relative paths because the relay's path route requires them.
- `ConversationView.tsx:251-261` reconnects a device and reloads the primary. The recovery steps differ, not the behavior.
- `quickSearchSource.ts` has no local branch. Search, commands and chats all use the place's transport.
- `stream`: apart from the browser card and file chip above, no local branch was found.

## Suggested order

1. B3, B8, B9 and B11: small and independent.
2. B6, with `initialDaemonId`.
3. B5.
4. S1 and S2 together, which also cover B7 and B13.
5. S4, with B1, B2 and B4 as its acceptance cases.
6. B10, B12 and S3 after a closer look.
