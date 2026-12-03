# Surfaces a machine has to appear on

## Summary

Today the machine is a property of the window. `RemoteIndicator` is in the title band when the window is on a server, and it is absent on This Mac. Settings > Environments connects one server and reloads the window. `Unreachable` replaces the window when that one daemon does not answer. A machine picker on the new chat, a badge on a chat, and an offline machine that does not blank the others, all cut across that. This page lists the surfaces. It does not specify layout.

## Where the machine is shown now

- `RemoteIndicator` (`apps/desktop/src/renderer/features/remote/RemoteIndicator.tsx`), rendered from `TitleBand.tsx`. A press opens Settings > Environments. It returns null when `remoteEnvironments.active` is null, so This Mac has no mark.
- `RemoteBanner` (`RemoteBanner.tsx`), under the title band, while the active connection is reconnecting, failed, or came back with a restart notice. The daemon sync banner yields to it (`apps/desktop/AGENTS.md`).
- Settings > Environments: `EnvironmentsPage`, `EnvironmentCard`, `EnvironmentNotice`, `EnvironmentDialog` (`apps/desktop/AGENTS.md`, Remote environments). This Mac is the first card and reads Connected while `activeId` is null. Each server has Connect, Disconnect, Edit, Remove. Connect makes it the only active environment and reloads.
- `Unreachable` (`apps/desktop/src/renderer/shell/Unreachable.tsx`): the first load failed, or the active environment has no address. Actions are Try again, Use This Mac, Open environments. Copy for host key, protocol mismatch and no daemon comes from `unreachableTextOf` (`features/remote/remoteView.ts`).
- `useRemoteMode` / `nativeFolderDialog` (`useRemoteMode.ts`): one boolean. Add folders, Clone repository, Locate, Open in editor / file manager / terminal, and the system clipboard all change or disable from it (`projectActions.ts`, `remoteView.ts` `localOnlyHint`).
- After a reload caused by Environments, `reopenSettings.ts` opens Settings > Environments again.

The fixture hook `?fixtures&remote=` draws those states without a daemon (`apps/desktop/AGENTS.md`). A per-machine state will need the same kind of fixture, or the screens cannot be checked without a server.

## New chat

The page is `DraftChat` (`features/agents/DraftChat.tsx`). The line under the composer already chooses the folder (`DraftFolderSelect`) and the place (`WorkspaceChips`). The machine is a third choice on that line: This Mac, or a connected server. It has to be chosen before `WorkspaceChips` asks git, because git is read from the daemon that has the folder (`useFolderRepository`).

The picker is disabled, with the reason, when that machine is offline or its protocol does not match (`creation.md`). A machine that does not have the repository yet is still selectable: the next step is clone, not a silent failure (`CloneRepositoryForm` is the existing clone UI, opened from `FolderList` and from project folders).

The same choice is needed wherever a draft is opened:

- sidebar New chat (`FolderWorktreesList.tsx` comments that it follows the main folder)
- Manage worktrees, "New chat in this folder" and "New chat in this worktree" (`WorktreeRow.tsx`). Those worktrees exist on one machine. The action should not offer to create them on the other
- Start on a task (`DetailPanel` tests open a draft with a workspace). The task's daemon is the machine, unless the board is merged later (`tasks-and-threads.md`)
- Hand off to a new chat (`stream/ForkMenu.tsx`). A hand-off copies a conversation on one daemon. The new chat stays on that machine

`NewChatDrafts` keys drafts by project id (`stores/NewChatDrafts.ts`). A draft has no machine. Adding one changes the stored shape, or drafts from two machines overwrite each other under one `prj_` id.

## Badge

The window-level indicator is the wrong object once two machines are on screen. A badge belongs on:

- the chat row in the agents list (`features/agents/Screen.tsx` is the screen; the row components live beside it)
- the chat header, next to the folder chip (`DraftChat` mentions `ChatFolder` for a chat that already exists)
- a thread row, which inherits its parent's machine (`threads.ts`)
- the task row, for as long as tasks stay on one daemon
- the notification, so a click can name the machine (`root.ts` `onNotificationClick` currently passes only `projectId` and `chatId`)
- the project switcher, when a group has folders on more than one machine. The switcher today selects a `prj_` id (`RootStore.selectProject`)

This Mac can stay unmarked on rows that are local, matching the current indicator, which is quiet on This Mac. A server row needs the environment's name (`RemoteEnvironment.name`).

## Offline and protocol mismatch

These strings already exist and should be reused per machine, not rewritten: `remoteView.statusView`, `failureAdvice`, `unreachableTextOf`, and the `RemoteFailure` union (`apps/desktop/src/shared/remote.ts`): `ssh-missing`, `unreachable`, `host-key-changed`, `auth`, `no-daemon`, `protocol-mismatch`, `unknown`.

Surfaces:

- The environment card, which already shows Connect and the failure notice
- `RemoteBanner`, per connection that the window is showing data from, not one banner for the window
- The machine picker row (disabled, with `failureAdvice`)
- A chat or task list section for that machine: last snapshot if one was loaded, marked stale, no send. Today's code has no stale snapshot. `RootStore` goes to `phase: 'unreachable'` for the whole window (`RootStore.load`)
- `Unreachable` remains right when every connection is down, including This Mac. It is the wrong page when only one server is down

`host-key-changed` still has no accept path (`apps/desktop/AGENTS.md`). That stays a window-level block for that environment only.

## Places that assume every path is on the daemon the window uses

These do not need a new control on day one. They need to use the chat's daemon, not `useRemoteMode()` of the window:

- Files tab and the file watcher (`apps/daemon/src/fs/`)
- Changes, commit, push (`features/changes/`)
- the in-app terminal (`terminals/service.ts` on that daemon)
- Open in editor / terminal program (`localOnlyHint`). On a server chat these stay disabled, as they are today when the whole window is remote
- paste of files from the system clipboard (`useRemoteMode`)
- the path in a folder chip, drawn with `RootSnapshot.home` of one daemon. A server path must use that daemon's `home` or it will not shorten, and a Mac path must not be shortened with the server's home

## Settings

Environments stays the place to add, trust, install and remove a server. Connect, as a "make this the only world", goes away once more than one connection is allowed. The card's status stays. Edit stays disabled while that connection is up if the current reason (the tunnel is using the saved host) still holds (`apps/desktop/AGENTS.md`: Edit is off while it is the active one).

Provider pages (`ProvidersPage`) show the agents of the daemon being asked. With N daemons, that page is per machine: path, sign-in and usage differ (`settings.md`). A switch that is a preference (enabled, permission) can be edited once and written to each connected daemon, and the page has to say when a daemon did not take it.

## Assumptions and limits

Row component file names inside `features/agents/` were not all opened. `Screen.tsx` is the screen that hosts the list. The project switcher component was not opened; `RootStore.selectProject` is the state it writes. No screenshot was taken. Fixture coverage of remote states is cited from the desktop guide, not re-run.
