# Device unification: Settings, Space setup and dialogs

Read-only audit at `46cfadc0f` on `kachurun/devices`. Everything was traced in code; nothing was run or tested. Paths starting with `features/`, `shell/`, `stores/` or `daemon/` are under `packages/app/src/`.

## Summary

Settings are stored by each daemon, but only four pages (Source control, Providers, Skills, MCPs) let the user choose one. Chat, Delegation, Worktrees and About call `root.transport` or `root.command`, so they always act on this computer. In the web version they have no daemon to act on. The Space folder editor can add, locate and clone on another device, but still cannot rename, remove, reorder or choose the main folder there.

The Cloud relay is a second cause. Its command list lacks `project.updateFolder`, `project.delete` and every `settings.*` command, and `/v1/power`, `/v1/archive-retention` and `/v1/database` are not relayed operations. UI changes alone cannot close those gaps.

Three changes cover most of this report:

1. One hook that resolves and opens a device by ID, and never substitutes another device.
2. Daemon settings read and written through the bound transport, with the relay policy extended.
3. One Space folder edit path for every device, which publishes to the shared folder list afterwards.

Size and risk use S, M and L.

## A. Behavior bugs

### A1. Settings switch to this computer when the selected device goes offline

- **Where:** `features/settings/SettingsDaemonScope.tsx:24-48`, fallback `available[0]` at line 46. `stores/RootStore.ts:2942` (`availableCreateMachines`) lists online devices only.
- **Now:** this computer is always in the list. A remote device leaves it when it goes offline, and the selection falls back to the first choice, which on desktop is this computer. With one choice left, the device picker is hidden too (line 58). The `offline` handling at line 147 is then never reached.
- **Scenario:** Providers is open for a server. The server drops, the page redraws with this computer's providers, and the next switch changes this computer. Opening provider settings from a chat on an offline device also lands here. In the web version it moves to another remote device.
- **Proposal:** keep the saved ID as the selection, add it to the picker as unavailable, and show the error with Retry. Use a default only when nothing was ever chosen. `SpaceFoldersEditor.tsx` already does this and says why in a comment.
- **Size S, risk S. Confidence high.** This contradicts the fail-closed rule.

### A2. Worktree and Delegation settings ignore the chosen device

- **Where:** `features/settings/WorktreeStartRow.tsx:37` and `:59`, shown inside the device-scoped Source control page through `SourceControlPage.tsx:287`. `BranchPrefixRow.tsx` with `stores/RootStore.ts:5295`. `DelegationPage.tsx:390, 427, 451, 471`.
- **Now:** Start from reads `root.worktreeStart` and writes to `root.transport`. The branch prefix goes to the primary daemon only. All of Delegation is this computer's.
- **Scenario:** in Source control, choose a server in the header and set Start from to Base branch. This computer changes. Agents on the server keep using the server's value (`apps/daemon/src/domain/workspaces.ts`, `defaultWorktreeBase`). Thread roles and limits for a server cannot be set at all.
- **Related:** `features/agents/DraftChat.tsx:578` passes `root.worktreeStart` for a draft on any device, so the base shown can differ from the one the device uses when no base is chosen.
- **Proposal:** keep these values per `DaemonSession`, filled from the root snapshot that every daemon already sends, and write with `daemonCommand`. Add `delegation` and `worktrees` to the scoped pages. Allow the needed `settings.*` commands in the relay, owner only.
- **Size M, risk M** (relay policy and older devices). **Confidence high.**

### A3. Folder settings of another device are refused over Cloud

- **Where:** `features/worktrees/FolderWorktreesList.tsx:230` opens `FolderWorkspaceDialog.tsx:153`, which sends `project.updateFolder`. That command is missing from `BACKEND_WORKSPACE_COMMAND_TYPES` (`packages/protocol/src/backendWorkspace.ts:97`).
- **Now:** Settings > Worktrees lists Spaces of connected devices and offers folder setup for them. The Cloud path validates the body in `apps/daemon/src/backend/workspace/requestProxy.ts:185` and answers "This daemon request body is not supported". The direct SSH path in `apps/desktop/src/main/backends/workspaceConnection.ts` checks the route but not the command type, so the same save can work there.
- **Scenario:** set a base branch or setup command for a folder on a Cloud device and press Save. An error appears. The same device reached over SSH accepts it.
- **Proposal:** add `project.updateFolder` as an owner-only command, because it can store a setup shell command. Add a test that sends every command the app offers for a place through both paths.
- **Size S, risk M** (security review of the setup command). **Confidence high** for Cloud, medium-high for direct SSH.

### A4. Add Space can use this computer's folder picker for another device

- **Where:** `shell/AddProjectForm.tsx:212` (initial transport), `:370-399` (`switchMachine`), `:398-423` (initial device), and the `FolderList` that takes `targetTransport`.
- **Now:** the transport stays the previous one until the new device opens, and stays so if opening fails. The folder list is active all that time. `openEnrolledDaemon` can also resolve with phase `unreachable`, which this form does not check while the folder editor does.
- **Scenario 1:** choose a server and press Add folders at once. The system dialog of this computer opens, and its path is later sent to the server.
- **Scenario 2:** choose a server, then return to this computer before it connects. The early return never clears `loadingMachine`, and the late `finally` skips it because the selection changed. Add Space stays pending until another device is chosen or the form is reopened.
- **Proposal:** derive the transport and pending state from the selected device ID, with no copied state, and disable the folder list until that device is ready. The shared hook in B1 does this.
- **Size S, risk S. Confidence high.**

### A5. A Space created on another device publishes no folders

- **Where:** `stores/RootStore.ts:3853`, method `addProject`. The local branch ends with `syncProjectFolders` (line 4019). The enrolled branch does not. `syncProjectFolders` (line 4034) and `syncLocalSpaceFolders` (`features/backends/spaceSync.ts:93`) only know this computer's links and transport.
- **Now:** locally, folder names and Git addresses go to the Space's shared list. For another device they never do. No daemon code was found that publishes them.
- **Scenario:** create a Space with a repository on a server, then open it on a laptop. The Space says it has no folders, so there is nothing to clone. On the server itself the folder has no shared entry, so the editor offers no Locate either. A Git remote added later on that device is not picked up.
- **Proposal:** make the sync take a device binding (project, link, transport), and run it after add and edit for every device. Longer term the daemon that owns the project could publish its own list, which also covers a closed app.
- **Size M, risk M** (duplicate entries, member rights, two devices publishing at once). **Confidence high** on the missing call, medium-high on every symptom.

### A6. Folder edits stop at Add on another device

- **Where:** `features/settings/projects/SpaceFoldersEditor.tsx:260` (`canEditProject={local || !scope}`), used at `:386`, `:535`, `:562`, `:571`.
- **Now:** on another device there is no Rename, Remove, reorder, choice of the main folder, or Clone from Git for a missing folder.
- **Scenario:** a wrong folder was added to a Space on a server. The user has no way to remove it from Settings or Edit folders.
- **Already there:** `workspaceBindingFor` and `root.command` route by project. `project.update` and the `project-folder-removal` preview are relayed. `removeFolder` already chooses the in-page confirmation when the device is not local.
- **Missing:** `project.updateFolder` in the relay (A3), and shared-list updates for that device (A5).
- **Proposal:** remove `canEditProject` and edit the project of the selected device. Reorder and remove can come first, with a decision on whether Remove means this device or the whole Space. Today's local Remove leaves shared entries that are linked to a folder.
- **Size M, risk M. Confidence high** that the controls are blocked, medium on the full effect of removal.

### A7. The web version shows settings that cannot work

- **Where:** `features/settings/SettingsWindow.tsx:316` (`WEB_EXCLUDED_SETTINGS_PAGES`) keeps Chat, Delegation and Worktrees. Rows: `DelegationPage.tsx:390`, `SharedAgentSwitch.tsx:33`, `SleepSettings.tsx:34`, `ArchiveRetentionRow.tsx:43`, `WorktreeStartRow.tsx:37`.
- **Now:** `root.transport` in the web version is the "No daemon is configured" transport, which rejects every call. Agents are reported as `ready` and empty.
- **Scenario:** open Delegation on the web. An error toast appears and every control is disabled. In Chat, Sleep and Archived chats fail to load.
- **Proposal:** fixed by A2 and B2. The existing empty state in `SettingsDaemonScope` covers an account with no devices. Until then, hide the affected rows on the web.
- **Size S as a stopgap, otherwise part of A2 and B2. Confidence high.**

### A8. Renaming a Space means two different things

- **Where:** `features/settings/projects/ProjectDetail.tsx:76-78`, `LocalNameRow` and `SharedNameRow`; `projectActions.ts:52` (`renameProject`).
- **Now:** a Space with a project here is renamed with `project.update`, on this computer only. A Space without one is renamed in the account, for everyone. The only sender of `spaces/update` is `useSpaceAdmin.ts`. Icons do reach the account in both cases, through separate code (`setProjectDefaults` and `admin.uploadIcon`).
- **Scenario:** an administrator renames a Space on the laptop that has its folders. The phone, the web version and teammates keep the old name. The same rename from the web reaches everyone.
- **Proposal:** choose by whether the Space is in the account, not by where its folders are. A linked Space uses `SpaceAdmin` and members see a read-only name. The local project name follows.
- **Size M, risk M** (existing local names that differ, offline edits). **Confidence high** on the code, medium on intent: no comment or commit explains the difference.

### A9. A Space deleted from the account can be stranded on another device

- **Where:** `features/settings/projects/deleteSpace.tsx:25`, where `isHere` checks `root.projects`, this computer's projects only. `project.delete` is not relayed. `navigationProjects` (`stores/RootStore.ts:487`) lists this computer's projects and account Spaces.
- **Now:** the confirmation can also delete the copy on this computer. For another device it neither offers that nor says a copy remains.
- **Scenario:** delete a Space that lives on a server with no screen. The server keeps the project and chats, and this app has no list that shows an unlinked project of another device.
- **Deliberate part:** `CHANGELOG.md` says the Space goes on as a local one on every other device. That suits a second laptop, less so a server used only remotely.
- **Proposal:** list the connected devices that hold the Space in the confirmation, with a choice for each. Needs `project.delete` in the relay, owner only.
- **Size L, risk L** (destructive). **Confidence medium-high.** Needs a product decision.

## B. Simplification

### B1. Four implementations of "choose a device and open it"

- **Where:** `SettingsDaemonScope.tsx:98-177`; `SettingsDaemonScope.tsx:81` (`selectedSettingsTransport`, a second resolver for search); `SpaceFoldersEditor.tsx:109-170`; `AddProjectForm.tsx:370-423`, twice. `UsageStatus.tsx:86-96` adds another web fallback.
- **Now:** each has its own rules for default, offline, retry and `unreachable`. A1 and A4 come from those differences.
- **Proposal:** a hook such as `useDevice(daemonId)` returning `{ status, transport, error, retry }`, with one device picker component. This computer is simply always ready. The default is an argument: this computer on desktop, the device that has the Space, or an explicit choice.
- **Size M, risk M. Confidence high.** Do this first.

### B2. Daemon-wide rows on the Chat and About pages

- **Where:** `SleepSettings.tsx:34`, `ArchiveRetentionRow.tsx:43`, `SharedAgentSwitch.tsx:33`, `providers/ChatTitlesRow.tsx:34`, `DatabaseMaintenanceRow.tsx:61`; the keep-awake switch in `features/backends/MachinesPage.tsx:326-346` and `:546`; the memory switch in `memory/MemoryPage.tsx:46`.
- **Now:** all act on this computer. Chat mixes them with preferences of this window, such as the send key, so scoping the whole page would be wrong.
- **Scenario:** archived chats on a server follow that server's own retention, which the app cannot show or change. A laptop used as a remote device cannot be told to stay awake from here.
- **Proposal:** move daemon-owned rows to the scoped pages or to a page for each device, and leave window preferences where they are. `SharedAgentSwitch` and Chat titles need only the bound transport, because their commands are already relayed. The others need relay operations. One Sleep control can replace the two that write the same value.
- **Size M, risk M. Confidence high** on current behavior, medium on placement.

### B3. Two branches of `addProject`

- **Where:** `stores/RootStore.ts:3853-4022`.
- **Now:** the same steps twice: find a known project, make the account Space, send `project.add`, discard an unused Space, select. They have drifted. Only the local branch links a known unlinked project and publishes folders (A5). Only the remote one keeps the Space when no answer came. With no team chosen, the local branch takes Personal or the first team, while the remote one fails with "Choose an authorized Space in Settings".
- **Proposal:** one flow over a device session. Pairing this computer stays a preparation step of the local device.
- **Size M, risk M. Confidence high.** Maintenance, apart from A5 and the team error.

### B4. Two ways to add a folder in the editor

- **Where:** `SpaceFoldersEditor.tsx:388-393` (`join`): `addFolders` with a later sync for this computer, `SpaceFolderSetup.add` for another device.
- **Now:** one edits the project and publishes afterwards. The other creates the shared entry and then attaches the folder, with recovery for lost answers. Members can add locally but not on another device (`:428-429`).
- **Proposal:** use `SpaceFolderSetup.add` for every linked Space, and `addFolders` only for a Space that is in no account. Keep local adding available offline, or say why it is not.
- **Size M, risk M. Confidence high** on the split, medium on the best target.

### B5. Two connection rules for the same editor

- **Where:** `features/spaceFolders/SpaceFolders.tsx:22-50`, `spaceFolderSetupConnection` and `spaceFolderEditConnection`; `ProjectDetail.tsx:64-66`.
- **Now:** the web version skips checks that desktop applies, although editing another device never needs a local daemon. `noMachineReason` (`:57`) uses the stricter rule, so the web version gives a different explanation for the same state.
- **Proposal:** one account check, plus a local-daemon check only when the chosen device is this computer.
- **Size S, risk S. Confidence high.** Maintenance only.

### B6. Source control keeps two copies of one switch

- **Where:** `SourceControlPage.tsx:38-39, 77-91, 122-146, 268-269`.
- **Now:** Sync after commit is read from `sourceControlPreferences` for this computer and from component state for another device. A failed remote read leaves the switch disabled with no message.
- **Proposal:** one per-device store with loading, value and error. Smart mode on the same card belongs to the window and should sit apart from per-device rows.
- **Size S, risk S. Confidence high.**

### B7. Different words for the same thing

- `shell/BrowseFolderDialog.tsx:25` and its heading say "Choose remote folder", with hard-coded English in the label and the read error. The picker already belongs to a named device, so "Choose a folder on {device}" is clearer.
- `desktop_settings_space_remote_unavailable` says "Remote machine unavailable" while the navigation says devices. `daemon/registry.ts` (`statusMessage`) has further hard-coded variants with "machine".
- `ProjectsPage.tsx:110` marks a Space as "Folders not set up on this computer" even when it is ready on another device. Naming that device would be more useful.
- `SettingsDaemonScope.tsx:131` has a hard-coded English empty state.
- **Size S, risk S. Confidence high.**

### B8. Web creates a Space in a separate form when no device is online

- **Where:** `shell/AddProjectForm.tsx:30-160` and `:177`.
- **Now:** `CloudSpaceCreateForm` repeats the organization and name fields. It appears only on the web. A Space with no folders is valid on every client.
- **Also:** if the only device comes online while the form is open, it is replaced and typed text is lost.
- **Proposal:** one form in which the folder section depends on having a device.
- **Size M, risk S. Confidence high** on the split.

## C. Branches judged legitimate

- `features/remote/useRemoteMode.ts`, `nativeFolderDialog`: the system dialog only knows this computer. `FolderList`, `CloneRepositoryForm` and `folderPicker` differ only in the picker.
- `shell/CloneRepositoryForm.tsx`: one form and one job over a transport.
- `features/spaceFolders/spaceClones.ts` and `SpaceFolderRow.tsx`: already work on any transport. Opening a folder in a local program is an OS action.
- `features/settings/mcp/McpSection.tsx`, open or copy a config path: `useOpenApps` returns nothing for another device, so the path is copied.
- `features/settings/skills/`, `mcp/`, `providers/`, `github/`, `gitlab/`, `sshKey/`: use the bound transport. `skills.changed` and `mcp.changed` from any device refresh them.
- `SpaceFolderSetup.ts:156-160, 305`, pairing: only this computer can pair itself, and an enrolled device already is.
- `SpaceFolderSetup.ts`, `isReachable`: fails closed when the account or device changes.
- `SpaceFoldersEditor.tsx`, web default: opening the editor makes folders on the device, so it asks when several devices could be meant. Explained in a comment from `49c6fa6f0`.
- `projectActions.ts:259` and `deleteSpace.tsx:30`, Move to Trash: an OS action of this computer.
- `MachinesPage.tsx:324, 410, 570`: this device's card, SSH setup and pausing connections need the desktop app.
- `DesktopAuthGate.tsx:49`, `ClientTrustNotice.tsx:159-167`, `AccountPage.tsx:887`: sign-in and client approval.
- Files, Browser, Computer use, System access, Dictation and the About updates section: programs, permissions and the shell of this computer.
- `memory/memoryStore.ts` and `SpaceTaskStorage.tsx`: account data, the same from every client.
- `ProjectDetail.tsx`, Show in lists, and hidden folders: preferences of this window by design.
- `shell/ProjectCard.tsx`, `FolderList.tsx`: the transport only decides how paths are shown.
- `shell/UsageStatus.tsx`: follows the open chat's device. Only its web fallback overlaps with B1.

## D. Suggested order

1. A1 and A4 through the shared hook (B1).
2. Relay policy and a parity test for commands (A3), with a security review.
3. Per-device daemon settings (A2, A7, B2, B6).
4. Folder publishing and editing for any device (A5, A6, B3, B4, B5).
5. Rename (A8), then deletion (A9) after a product decision.

## E. Open questions

- Does Remove on a folder take it out of the Space for everyone, or only on that device?
- Should Delegation and worktree defaults be set per device, or once for all of the user's devices? `.briefback/multi-machine/research/settings.md` considered copying them.
- Should an older device that lacks a new relay command show a disabled row with an update prompt?

## F. Not checked

- No live app, device or web session was used.
- The direct SSH result in A3 comes from the missing body check in the desktop proxy, not from a request.
- `features/agents` and `features/tasks` were read only where these flows lead into them.
