# Creating a chat on a chosen machine

## Summary

Today a chat is created on whichever daemon the window is bound to. The person picks a folder of a project that already exists on that daemon, then a place in it: the folder's checkout, a new worktree, or an existing worktree. The daemon writes the chat and, for a new worktree, the workspace row. The worktree directory is created on the first turn, on that machine. Nothing in this flow looks at another machine. Clone is a separate dialog that uses the same daemon's git. If that daemon is offline, or speaks another protocol major, the window has no daemon at all.

## The flow that exists

The new-chat page is `DraftChat` (`apps/desktop/src/renderer/features/agents/DraftChat.tsx`). No chat exists until the first message. The composer sends `chat.create` and then the message.

The place is chosen on that page:

- folder: `DraftFolderSelect`, hidden when the project has one folder (`ui.draftFolderId`, default the main folder)
- place: `WorkspaceChips` (`apps/desktop/src/renderer/features/agents/WorkspaceChips.tsx`), from `useFolderRepository` (what git says) and `ui.draftWorkspace`. `effectiveChoice` is what the first message actually sends
- a branch for the folder's own checkout is switched by the daemon as the chat is created (`useMainBranch` in the same file's comment)

Other doors to the same page: the sidebar's New chat, Manage worktrees (`apps/desktop/src/renderer/features/worktrees/WorktreeRow.tsx`, "New chat in this folder" / "New chat in this worktree"), and Start on a task, which opens a draft and sends on the first message so the person picks the agent and the worktree first (`apps/daemon/AGENTS.md`, Chat per task).

`chat.create` with `workspace` waits for git, reads the repository, and records a `workspaces` row. It does not create the directory (`apps/daemon/AGENTS.md`, Making the row; `apps/daemon/src/domain/workspaces.ts`). `{ mode: 'main', branch }` switches the folder's checkout and stores no workspace row. `{ mode: 'new' }` records a managed worktree. `{ mode: 'existing', path }` records a worktree git already lists.

On the first turn, `prepareWorkspace` runs `git worktree add` under `CLOWDY_WORKSPACES_DIR` on that daemon's machine, then the folder's setup (`ProjectFolder.settings.setup`): copy named files from the main checkout, then a shell command (`apps/daemon/src/domain/workspaceSetup.ts`, described in the daemon guide). A remote base is fetched with `git fetch` and `GIT_TERMINAL_PROMPT=0`. A failed fetch of a ref that was fetched before is a warning. A failed fetch of a ref that was never fetched fails the turn.

The agent process is started by that same daemon (`apps/daemon/src/runs/`). Its `cwd` is the worktree, else the chat's folder, else the project's main folder.

## When the repository is not on that machine

There is no clone inside `chat.create`. The person clones first, then the new folder is added to a project like any picked folder.

`POST /v1/git/clone` runs the daemon's `git` (`apps/daemon/src/git/clone.ts`): `git clone --progress --no-recurse-submodules`, no shell, the address after `--`. Credentials:

- `WriteEnvironment` sets `GIT_TERMINAL_PROMPT=0` and takes `SSH_AUTH_SOCK` from the login shell of the account the daemon runs as (`apps/daemon/src/git/writeEnv.ts`). A password prompt cannot be answered. A key the agent does not hold fails the clone.
- An embedded `user:token@` in the address is accepted and stripped from logs (`credentialsOf` in `clone.ts`).
- The SSH tunnel to the daemon sets `ForwardAgent=no` (`apps/desktop/AGENTS.md`, ssh). The Mac's agent is not forwarded to the server. Git on the server uses the server account's keys and git config.

The dialog is `CloneRepositoryForm` (`apps/desktop/src/renderer/shell/CloneRepositoryForm.tsx`). It asks `GET /v1/git/clone-target` for the path, then clones, then the caller adds the folder (`FolderList.tsx`: the clone sits beside Add folders). On a remote environment the system folder dialog is absent; the path is typed, a project is created on the server, or a repository is cloned there (`apps/desktop/src/renderer/features/remote/useRemoteMode.ts`, `nativeFolderDialog`). Those paths are the server's paths, because the only daemon is the server's.

So a chat on a server that does not have the repo is: clone with the server account's git, `project.add` (or add the folder to the matched project) on that daemon, then the existing `chat.create`. Whose key is used is already decided by the clone code: the account that runs that daemon. The Mac's GitHub login is not consulted.

A local path in the address is legal (`clone.ts` allows an absolute path). That path would be on the daemon's machine. Cloning from the Mac's disk onto the server is not this API.

## Offline

While the active environment has no address, `getDaemon` returns nothing and the window is `Unreachable` (`apps/desktop/src/renderer/shell/Unreachable.tsx`, `source.ts`). The page can retry, switch to This Mac (`disconnect`), or open Environments. It cannot show this Mac's projects in the same window while the active environment is down, by design: a window is never given this Mac's daemon while an environment is active (`apps/desktop/AGENTS.md`).

A tunnel that was up and then drops keeps the address. The window stays, `RemoteBanner` says reconnecting, and requests fail until the tunnel returns (`RemoteBanner.tsx`). Runs on the server keep going, because the daemon is on the server. The window is stale until the feed reconnects. A daemon restart on the host interrupts runs; the next `connected` carries a notice (`connection.ts`, described in the desktop guide).

This Mac's daemon being down is the same Unreachable page with no environment name. Retry reloads the window (`apps/desktop/AGENTS.md`, Failure).

With several connections, one offline machine is this banner and this empty address, scoped to that machine. The other transports stay. Today's `Unreachable` replaces the whole window because there is only one transport.

## Protocol

`PROTOCOL_VERSION` is `2` (`packages/protocol/src/api.ts`). It is a major: the comment in `apps/desktop/src/main/ota.ts` calls it the shell's protocol, and a bundle must speak it.

On connect, the SSH path reads `daemon.json` and throws `protocol-mismatch` before it treats the tunnel as ready when `info.protocol !== PROTOCOL_VERSION` (`apps/desktop/src/main/remote/connection.ts`, `#protocolMismatch`). The message tells the person to update the app or the server, whichever is older. Retries stop for that failure (`apps/desktop/AGENTS.md`). The same check exists on the direct path (`apps/desktop/src/main/remote/directConnection.ts` compares `health.protocol`).

After the tunnel is up, every renderer request sends `x-clowdy-protocol` (`httpTransport.ts`). The daemon rejects a header whose integer is not its major (`apps/daemon/src/http/guard.ts`, `protocolMismatch`). A missing header is accepted. The renderer always sends one, so a skew becomes a refused API, not a silent mix.

`Health` also reports `protocol` (`connection.ts` checks it again on the health response). A server the app cannot speak to should stay in the environment list as `protocol-mismatch` and should not be offered in the machine picker. The other machines stay usable. That is a change from today, where the mismatch is the window's only status.

A chat created on a daemon of another protocol is not a degraded chat. The app should not send `chat.create` there.

## What a machine picker has to call

For a machine that already has a folder grouped with this project: `chat.create` on that daemon, with that daemon's `projectId` and `folderId`, and the workspace choice. Ids from the Mac's project row must not be sent.

For a machine that does not: `POST /v1/git/clone` on that daemon, then create or extend the project there, then `chat.create`. The clone target's parent directory is a server path. The projects directory on a server is that daemon's `CLOWDY_PROJECTS_DIR` (`apps/daemon/AGENTS.md`), not the Mac's `~/Clowdy/projects`.

The branch prefix sent with `{ mode: 'new' }` is the client's (`chat.create`'s `branchPrefix`; the daemon stores one of its own in `app_settings` and also accepts the client's). Worktrees already created keep the prefix they were made with.

## Assumptions and limits

The composer submit path was followed from `DraftChat`'s header comment and the daemon guide, not by reading every line of `Composer.tsx`. `directConnection.ts` was confirmed to check `PROTOCOL_VERSION` by search, and its reconnect loop was not read. Clone was not executed. No check was made of how a server account without `ssh-agent` fails in the actual git text, beyond `WriteEnvironment` and `GIT_TERMINAL_PROMPT=0`.
