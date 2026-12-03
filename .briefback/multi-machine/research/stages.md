# Stages

## Summary

Eight stages. Each can ship on its own and each leaves the current one-daemon window working for anyone who does not use the new path. Stage 1 is the smallest thing that shows a second machine inside the same window. The risky jump is stage 3, the first write to a daemon that is not "the" daemon. Do not start stage 3 before a folder match from stage 2 is visible, or the write will use the wrong `prj_` id.

The largest unknown is still the one in [index.md](index.md): a project that is not a single origin. Stages 1 and 2 can ship with a strict rule (match on normalized origin of one folder, leave everything else listed under its machine) and the owner can widen it later.

## 1. A second connection, read-only

The window stays on This Mac. One saved environment can be connected at the same time. Its projects and chats are listed, and nothing on that list sends, creates or deletes.

Touches: `RemoteService` (one `#connection` becomes a set, `apps/desktop/src/main/remote/service.ts`), `getDaemon` / preload so the second address exists without replacing the first (`index.ts`, `preload/index.ts`), a second `HttpTransport` that is not `RootStore`'s, and a list surface (`ui.md`). `windowsMustReload` must not fire when the second tunnel connects. The local keeper stays as it is.

Risk: the token and the port. `holdLoopbackPort` and `setAddress` assume one tunnel. A bug here shows the server's chats in the Mac's store or sends the Mac's token to the server's port. Read-only limits the damage. Protocol mismatch on the second daemon is that card's failure, not `Unreachable` for the window.

Check: This Mac's chats still send. The server's list appears and a click does not open a composer that writes. Disconnecting the server leaves This Mac up. Reloading the window does not drop the Mac's draft.

## 2. Group by origin

Ask `projectsInfo` on each connected daemon and group folders whose `remoteUrl` normalizes the same way (`identity.md`). The project list shows one row for a repository that exists on both, with both machines under it. Folders with no origin, the personal space, and a project whose folders disagree stay listed under the machine.

Touches: a normalizer in the renderer (there is nowhere to reuse; `remoteUrl` is raw), the project list's identity (`clowdy:selected-project` must not stay a bare `prj_` id), `RootStore.selectProject` only for the daemon the person is working on.

Risk: false matches (`git@` vs `https`, `insteadOf`, `.git`). Prefer missing a match over joining two forks. Show the raw url somewhere the person can see when a group was made, so a bad join is visible.

Check: the same GitHub repository on both machines becomes one row. A repo with no remote stays on its machine. Two different remotes that share a name do not join.

## 3. Create a chat on a machine that already has the folder

The new-chat line gains a machine (`DraftChat`, `WorkspaceChips`). `chat.create` goes to that daemon with that daemon's project and folder ids. The worktree is prepared on the first turn, as today (`creation.md`). This Mac's create path stays the current code when This Mac is chosen.

Touches: `DraftChat.tsx`, `WorkspaceChips.tsx`, `NewChatDrafts.ts` (store the machine), the transport used for that send. Not the task board.

Risk: the first cross-daemon write. A Mac `folderId` sent to the server creates a chat in the wrong project or a 404. Drafts keyed only by project id collide. Notifications from the server's feed must not call `selectProject` with an id from the other snapshot (`root.ts`).

Check: a chat created on the server shows on the server's list, its worktree path is on the server (`CLOWDY_WORKSPACES_DIR` there), and a chat created on This Mac does not appear in the server's database. The server daemon keeps the run if the laptop's window closes (process check on the server, not from the window).

## 4. Clone when the folder is absent

If the chosen machine has no folder in the group, `POST /v1/git/clone` runs on that daemon, then the folder is added to a project there, then stage 3's create runs. Credentials are that daemon's git (`clone.ts`, `writeEnv.ts`). The Mac's ssh agent is not forwarded.

Touches: `CloneRepositoryForm` or a thinner caller, `project.add` / folder update on the target daemon, the picker state "this machine does not have it yet".

Risk: clone into the wrong directory, a credential in the url ending up in a log (the clone code already strips `user:token@`; a new caller must use that path), a half-created folder when the request is cancelled (`clone.ts` removes what it made). A server account with no key fails with git's line and no prompt. The person needs that line, not a spinner.

Check: cancel removes the partial folder. A second clone of the same url on a machine that now has it is refused by the target check (`GitCloneTarget.blocked`). This Mac is not written to.

## 5. One machine down, or the wrong protocol

Offline, reconnecting, `no-daemon`, `auth`, `host-key-changed` and `protocol-mismatch` are states of one connection (`shared/remote.ts`). The other connections, including This Mac, keep their lists and their composers. `Unreachable` remains only when the window has no daemon at all.

Touches: `Unreachable.tsx`, `RemoteBanner.tsx`, `RemoteIndicator` (it can no longer mean "the window"), `RootStore.load` (a failed second snapshot must not set `phase` to `unreachable`).

Risk: a reload that still calls `windowsMustReload` when one tunnel's token changes, which would throw away drafts on the machines that were fine. A stale list that still accepts a send and then fails in a way the person cannot tell from a send that never left.

Check: stop the server's ssh and keep sending on This Mac. Point a second environment at a daemon of another protocol major and see the picker row disabled with the existing mismatch text (`connection.ts`).

## 6. Preferences set once

When the person changes a preference from [settings.md](settings.md) (enabled, permission, boolean switches, branch prefix, delegation, thread limits, attribution, disabled skills by name), write it to each connected daemon and show a daemon that did not accept it. Do not copy `path`, sealed `env`, or `agents.json` as a file.

Touches: provider settings UI (`ProvidersPage`), `branchPrefix.ts`, the daemon commands those screens already call. The write fan-out is new.

Risk: two daemons on different versions, one missing a setting id (`registry.ts` rejects an unknown setting). A partial write leaves the machines different. Say so on the screen. Do not retry by copying the file.

Check: toggle a permission preset, see it on both daemons' `agents.json` overrides, and see the other daemon's `path` unchanged. Turn the server's tunnel off, toggle, and see the failure named.

## 7. Badge, so two boards stay two boards

Chats, threads, tasks and notifications show the machine (`ui.md`). Task keys are not merged. A click on a notification selects the machine and then the project. `clowdy task` inside an agent is unchanged (`tasks-and-threads.md`).

Touches: chat rows, task rows, `onNotificationClick` in `root.ts`, the OS notification payload (it has to gain a machine id). The main process shows the notification (`preload`, `showNotification`).

Risk: a notification minted before the payload change, which has no machine, opens the wrong project. Treat a missing machine as This Mac only when This Mac's snapshot contains the id.

Check: `CLO-1` on both machines renders as two rows. A click on the server's notification does not open the Mac's task. A thread row shows the parent's machine.

## 8. Use the server chat while This Mac stays connected

Open a server chat's stream, files, changes and terminal through that chat's transport, with This Mac's connection still up. Open-in-editor and the system clipboard stay disabled for that chat (`localOnlyHint`).

Touches: `ProjectState` is constructed with one transport today (`RootStore.prepareProject`). It needs the chat's transport. Files (`http` file routes), changes, and `TerminalSocket` (`httpTransport.ts`) must use that base url. `RootSnapshot.home` for path display must be that daemon's home.

Risk: the largest mix-up. A file write or a terminal WebSocket aimed at the wrong port is the same bug as stage 1, with effect. Do this only after stage 1 has held two tokens apart under a reload and a reconnect.

Check: type in a server terminal and see the session on the server (`TerminalService` is in memory there). Edit a file and see it on the server path. A Mac chat's terminal is a different session. Closing the laptop is out of scope for an automated check; the server process and the run status after the window quits are the check.

## What the owner decides

Recommendations, so a later grill starts from a position:

- Projects with no single origin stay listed under their machine. Match a folder only when both sides have an `origin` that normalizes to the same host and path. Do not auto-merge the personal space.
- The task board stays per machine through these stages. One combined board is a later product, with its own key rules.
- Preferences in the "set once" list above are written to every connected daemon. Paths, env, sign-in, usage, sleep mode and Open-with stay on the machine. Setup command is copied only when the person asks.
- An offline machine keeps the last list, marked stale, and does not accept a send.
- Clone uses the account of the daemon on that machine. The Mac's keys are not forwarded.

## Assumptions and limits

No stage was prototyped. File lists are the modules named in the other pages, not a diff. `ProjectState`'s constructor was confirmed from `RootStore.prepareProject` and not read in full.
