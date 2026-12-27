# Panel and features: local vs another device

Scope: `packages/app/src/features` except agents, chats, settings, backends, remote, spaceFolders and quickSearch. Paths below are relative to `packages/app/src`. Source was read at `4c7406f02`. Everything here comes from reading the code: no tests and no running app, so each bug still needs a reproduction test before its fix.

"UI project" is the sidebar Space. "Native project" is the daemon's own project behind it. A Space can have one native project on this computer and others on other devices. A Space with no local project is `backendOnly` in the UI state.

## Main cause

The Agents screen and the side panel wrap their content in the binding of the active place (`features/agents/Screen.tsx:760`, `features/sidePanel/SidePanel.tsx:53`). Everything the shell mounts beside them has no such wrapper: the rail, the floating Ask window, the browser glue (`shell/Shell.tsx:94-99`). There `useProjectState()` falls back to `root.selectedProject` (`stores/hooks.ts:33-41`) while `usePlaceTransport()` resolves by the open chat, run or draft of the UI project (`daemon/usePlaceTransport.ts:27-70`). The two can therefore name different devices: a local project with a remote transport. Locally both are the right answer, so the gap shows only on another device.

One provider for the active place, reused by the shell, would fix findings 1 and 6. Finding 2 has the same origin (shell code reading the UI project) but needs its own condition changed.

## Behavior bugs

### 1. The floating Ask window works on the wrong project

- Where: `features/sideChats/FloatingSideChats.tsx:198`, `features/sideChats/SideChatsView.tsx:30,34,183`, `features/sideChats/EmptyAsk.tsx:26`, mounted without providers at `shell/Shell.tsx:97`
- Local: `useProjectState()` is the selected project, which owns the chat. Works.
- Another device: it is still the UI project, so its chats are those of this computer, or none for a `backendOnly` Space. The docked Ask is right, because `SidePanel.tsx` wraps it in `withPlace`. Floating is the default (`sideChatsStore.ts`, `docked = false`).
- Scenarios:
  - Open a chat on another device and choose Ask on a message. `startSideChat` creates the side chat on that device, then the window looks it up in the UI project and shows "Chat unavailable".
  - Open an empty Ask there and send. `EmptyAsk` passes the UI project's ID while `Composer` takes the daemon from the transport of the open chat (`features/chats/Composer.tsx:379-381,1326,1357`). The device gets a project ID it does not have and refuses.
- Fix: extract the wrapper from `SidePanel.withPlace` into a shared `ActivePlaceProvider` and put the floating window in it.
- Also: the tab list is kept per UI project, but each tab is looked up in one native project. With chats on two devices in one Space, tabs from the other device read "Chat" and open as unavailable, docked or floating. Resolve each tab through its own chat's daemon.
- Also: `panelTabBeforeAsk` receives the UI project at `FloatingSideChats.tsx:201` and `shell/shellCommands.ts:174`, while the rail passes the active one (`SidePanelRail.tsx:147`).
- Risk/size: M. Confidence: high.

### 2. The built-in browser does not work in a Space that is only on another device

- Where: `features/browser/BrowserLinks.tsx:19,34,43,52,68,95`, `features/browser/BrowserPreview.tsx:65`, `shell/shellCommands.ts:139`
- Local: the main process is told which Space is shown, and tabs belong to it.
- Another device, Space without a local project: `backendOnly` sends `{ type: 'space', space: null }`. The Browser tab is still offered, because the rail uses `root.hasActivePlace` (`stores/RootStore.ts:1752`), which is true for a connected device. In main, `#new` throws `No space is open` (`apps/desktop/src/main/browser/browser.ts:1224`) and `revealOrOpen` throws `Browser space changed` (`browser.ts:1290`).
- Scenario: in such a Space open Browser, type `https://example.com`, press Enter. The toast says the browser couldn't be updated. Links from chat always go to the system browser, the reopen-tab key is off, and the agent tab preview never shows.
- Fix: replace the `backendOnly` checks with `hasActivePlace`. The check was carried over mechanically from `sharedChatsShown` in `12b941251`, when such a Space had no chats to open.
- Keep the authorization of agent browser control as it is; this is only about which Space owns the tabs.
- Risk/size: S. Confidence: high.

### 3. Unsaved edits and a typed commit message are lost after Retry or wake

- Where: `daemon/registry.ts:198-201`, `features/files/useFilesStore.ts:9-20`, `features/changes/PlaceChanges.ts:694`, `features/changes/CommitDraft.ts:368`
- Local: the primary transport object lives as long as the window. A new address goes in through `setAddress`, so stores keyed by it survive.
- Another device: a drop that main recovers by itself keeps the transport. But Retry, and the retry on wake or when the directory reports the device online (`RootStore.ts:4262`, `retryOfflineEnrolledDaemons`), call `openEnrolled`. When the answer is connected, it always creates a new `HttpTransport`. Every `WeakMap<Transport, ...>` then starts empty.
- Scenario: edit a file on another device without saving, let the laptop sleep, wake it. The Files tab comes back with the saved text and the edits are gone. The commit message, the chosen changes scope and the terminal choice go the same way.
- `FilesStore` already has a `drafts` map made for this (`FilesStore.ts:63,123,188`), but `filesStoreOf` never passes it, so it is dead code today.
- Fix: in `#openEnrolled`, reuse the previous transport and call `setAddress` when it supports it. Then remove the unused `drafts` path or wire it. The longer version is finding 9.
- Risk/size: M; a reused transport must still trigger the full resync that replacement causes now. Confidence: high on the code path; the wake case also depends on main not having reconnected first.

### 4. Set up GitHub and similar buttons open this computer's settings

- Where: `features/changes/GitHubSetup.tsx:72`, `features/changes/GitLabSetup.tsx:78`, `features/changes/CommitBox.tsx:750`, `features/changes/RemoteMenu.tsx:408`
- Local: Settings > Source control opens on this computer. Right.
- Another device: the same page opens on whichever device was last selected in Settings, this computer by default. Nothing calls `setSettingsDaemonId`.
- Scenario: a chat on a server says GitHub CLI is not signed in. The button opens Source control for this Mac, where GitHub is signed in, so it looks as if nothing is wrong. Signing in there does not help the server.
- Other callers already do it right: `features/agents/DraftChat.tsx:611`, `features/agents/Screen.tsx:749`, `shell/UsageStatus.tsx:364`, `features/chats/Composer.tsx:602`.
- Fix: one helper that takes the page and the transport, sets the device and opens the page. Use it at all eight sites.
- Outside this area, same omission: `features/chats/ReadOnlyNotice.tsx:61` (Providers).
- Risk/size: S. Confidence: high.

### 5. A missing folder on another device cannot be located from its menu

- Where: `features/openWith/useFolderRepair.ts:31-40`, `features/settings/projects/projectActions.ts:361`
- Local: a missing folder offers Clone, Locate and Remove from Space.
- Another device from the desktop: no Locate, because only the system dialog is considered. In the web version Remove is hidden too, since it needs `window.desktop.chooseDirectories`, although it is a daemon command with a normal confirmation.
- Scenario: a folder was moved on a server. Its menu says it no longer exists and offers no way to point to the new place. This is the same kind of gap `49c6fa6f0` fixed for adding folders.
- Fix: use `openBrowseFolderDialog(transport, ...)` when there is no native dialog, and drop `hasDialog` from Remove. Settings has the same limit for folders without a setup row (`features/settings/projects/SpaceFoldersEditor.tsx:438`).
- Risk/size: S. Confidence: high.

### 6. The rail misses pull requests of a chat on another device

- Where: `features/sidePanel/useChangesSummary.ts:50`, `features/changes/branchPullRequests.ts:492-496`
- Local: the Changes item shows the merge icon and an open PR dot.
- Another device: git facts are read with `binding.transport` from `panelPlaceBinding`, but `useBranchPullRequests` takes no transport and resolves its own from the UI state. With a chat of the other device explicitly open, both should agree and the rail is right. They can disagree when the place comes from a fallback or an override: no chat is chosen and the panel falls back to a ready device, a draft or checkout holds `null` (finding 10), or the panel was opened for a place on another device. The history is then asked from the wrong daemon with a project ID it does not have.
- Scenario: in one of those states, a branch on a server has an open PR and nothing uncommitted. The Changes tab lists the PR, while the rail lacks the merge icon and dot unless the current PR from git facts covers it.
- Fix: accept an optional transport, as `useGitFacts` does, and pass `binding.transport`; or solve it with the shared provider.
- Risk/size: S. Confidence: high that the two reads use separate resolution, medium that a user meets the mismatch. The states above were not each traced to the end.

### 7. The Tasks tab has no Close button

- Where: `features/tasks/Screen.tsx:489`
- Local: the Tasks tab in the side panel has Close, like other tabs.
- Another device, Space without a local project: `canClose={!project.backendOnly}` hides it. The flag was meant for Tasks as the whole page, which the shell shows only when the Space has no device at all (`shell/Shell.tsx:163`).
- Fix: let the caller say whether the screen is in the panel.
- Risk/size: S. Confidence: high.

## Simplification without a known bug

### 8. Three ways to ask for a folder

`shell/FolderList.tsx:213-217`, `shell/CloneRepositoryForm.tsx:167-171` and `features/spaceFolders/SpaceFolders.tsx:94-105` each choose between the system dialog and the folder list of a device, with different tests (transport locality in two, daemon ID in one). Two more places know only the system dialog (finding 5). Make one `folderChooser(transport)` that returns a function or nothing. Size S, low risk. Confidence: high.

### 9. One device has up to three transport objects

For another device, `transportOf` returns the raw transport or an "unavailable" one (`daemon/registry.ts:108`), while Settings and `ProjectState` use a gated proxy (`RootStore.ts:2040`, `SettingsDaemonScope.tsx:176`). Stores in `WeakMap<Transport, ...>` (files, terminals, servers, git facts, worktrees, pull requests, avatars) therefore exist separately for Settings and for the panel. Locally there is one object. No visible bug was traced beyond finding 3, but each new cache repeats the risk. Give each daemon one stable gated transport and return it everywhere, or key the stores by daemon session. Size L, medium risk. Confidence: high on the structure.

### 10. `null` means this computer

Drafts and checkouts store `null` for this computer and an ID for others, so callers repeat the conversion: `features/worktrees/FolderWorktreesList.tsx:152`, `features/worktrees/worktreeActions.ts:347`, `features/servers/CommandsEditMenu.tsx:64`, `features/tasks/commands.ts:139`, and about eight more in agents, chats and shell. `null` also means "not chosen": `activePlaceBinding` resolves it to any ready device, local first (`RootStore.ts:3135-3141`). Store the daemon ID always and keep `null` only for not chosen. Saved drafts need a migration. Size M, medium risk. Confidence: high.

### 11. Separate local and remote paths for chats of a task

`features/tasks/sharedChatResolvers.ts:33-120` has `localChatOf` and `remoteChatOf`, `onOpenLocal` and `onOpenRemote`, and `SharedTaskChats.tsx:92-98` and the timeline branch on them again. Local rows are found through memberships, remote ones through bindings, though `projectBindings` includes this computer with its `machineId`. Replace them with one resolver by `machineId`; connecting first is a step only when the device has no ready binding. Size M, low risk. Confidence: high.

### 12. Smaller duplicates

- `features/changes/changeComparisonBase.ts:42`: `root.command` for this computer, bare `transport.command` for others, which skips the daemon session. Use `root.commandFor(transport, input)`. S.
- `GitHubSetup.tsx:36` and `GitLabSetup.tsx:42`: the first read is requested only when the store is not this computer's. Refresh when idle, for any device. S.
- `features/sidePanel/useTerminalSummary.ts:21-28`, `infoSelection.ts:23-29`, `shell/shellCommands.ts:309`: each spells out "local or connected". A local entry is registered as connected, so `status === 'connected'` is enough. Put it on the binding. S.
- `features/tasks/commands.ts:140-180`: three fallbacks for older root shapes around `ensureSpaceMachine`; the real root has it. Keep the first. S.
- `features/tasks/LocationsSection.tsx`, `useTaskArtifacts.ts`, `useTaskEvents.ts`, `useTaskAttachments.ts`, `uploadTaskFile.ts`: a daemon path beside the Space path. `hasLocalTasks` is set only by the fixture transport, so this appears to serve fixtures. Moving fixtures to a task source would remove it. M. Confidence: medium.
- Stale comments say servers do nothing on a remote host: `addServer.ts:40`, `serverActions.ts:79,185`, `useServers.ts:59`. The code runs them on any device. S.
- `features/sidePanel/CornerMascot.tsx:150`: the busy face follows only this computer's CPU, and polls an unavailable transport every 5 seconds in the web version. Cosmetic. S.

## Legitimate or already owned, do not audit again

- `features/openWith/openApps.ts:38`: editors, terminals and Finder are programs of this computer.
- `features/browser/useOpenFileInBrowser.ts:18`: a `file:` page needs the file on this computer.
- `features/files/systemClipboard.ts:75`: the system clipboard holds local paths; copy and paste inside the tree still work through the daemon.
- `features/servers/serverActions.ts:227,241` and `stream/BrowserSitePreview.tsx:42`: `localhost` of another device is not opened here, since it would load this computer's port. A real product gap, but routing over SSH is in progress on this branch (`aaee03d34`, `f7501adc0`, `.briefback/clo-281-browser-automation`). Remove the refusals with that work.
- `features/settings/projects/projectActions.ts:259`: Move to Trash uses this computer's Trash.
- `features/sidePanel/SidePanel.tsx:57`: offline, connecting and revoked states close the panel content and offer Retry.
- `features/tasks/commands.ts:111-138`: picks a device only when the Space has none here, and keeps the draft's device.
- `features/tasks/Screen.tsx:132`: "only here" is about a Space without an account.
- `features/memory`: notes live in the backend; the daemon setting is the owner's.
- `features/notifications`, `features/native-activity`: use the activity of all devices and carry the daemon ID.
- `shared/watchGitHubChanges.ts`: subscribes on the transport it is given, not on the primary feed.
- Cache keys without a daemon ID (`FilesStore` tabs in storage, `CommandsEditMenu` pending writes, Ask drafts, `refreshFolderGit`): project, folder and worktree IDs are ULIDs with 80 random bits (`apps/daemon/src/ids.ts:50`), so two devices do not share them unless a data folder was copied.
- Terminal, files, changes and worktree actions called from the panel: transport comes from the binding or from `transportFor` with native IDs. No fallback to this computer was found.

## Suggested order

1. Findings 2, 4, 5 and 7: small and independent.
2. The shared `ActivePlaceProvider`, which fixes 1 and 6.
3. Finding 3 with a reconnect test, then 9.
4. Findings 8, 10, 11 and 12.

Tests for 1, 2 and 6 need a Space with a second device, one variant with a local project and one without. The fixtures in `features/agents/EnrolledSpace.test.tsx` cover the setup.
