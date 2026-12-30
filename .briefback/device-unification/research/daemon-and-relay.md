# Daemon routes, relay and desktop main: local and remote device differences

Read-only audit. Checked by running the production classifier on the requests the real `HttpTransport` builds, plus source tracing. No live device was used.

## Summary

- An enrolled device is reached in two ways, and they do not accept the same requests.
  - **SSH direct:** the desktop proxy forwards `/v1/interactive` frames to the native daemon without checking each one, so nearly every JSON request works.
  - **Relay:** the worker checks every frame against `packages/protocol/src/backendWorkspace.ts`. Anything not listed there is refused.
- As a result, a feature can work over SSH and stop working when the same device is reached through the backend.
- Reads, Git, files, servers, sign-ins, skills and MCP are at parity. The gaps are commands, one terminal read and machine-wide settings.
- The refused commands date from an early rule that a remote workspace is a "local workspace core" ([earlier command checks](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/enrolled-machine-parity/stage2-workspace-actions-evidence.md#L28-L44)). Access is now owner-only, and many exclusions from that list were already lifted.
- The relay's refusal has no `requestId`, so the client does not recognise it as a command result. It sends the command three times, then shows "The daemon answered 400" (`packages/app/src/daemon/httpTransport.ts:202`, `:1805-1855`).

## Behavior bugs

### 1. Add Space on another device is refused through the relay and leaves an empty Space in the account

- **Where:** `packages/app/src/stores/RootStore.ts:3884-3919` creates the account Space, then sends `project.add` with `backend`. `packages/protocol/src/backendWorkspace.ts:160` refuses any command with a `backend` field.
- **Local:** the daemon adds the project and links it (`apps/daemon/src/commands/project.ts:24-29`).
- **Other device:** refused. The client turns the refusal into `unavailable`, reads that as "no answer came" (`RootStore.ts:3918`) and skips the cleanup.
- **Scenario:** choose a cloud-only device in Add Space, pick a folder, press Add. An error appears and an empty Space stays in the account. Each retry makes another.
- **Why tests miss it:** `EnrolledSpace.test.tsx:1163-1190` mocks the remote `command`. `backendWorkspace.test.ts:462` asserts the refusal.
- **Proposal:** accept `backend` on `project.add` when its `backendId` is the backend carrying the request. Treat a 4xx refusal as an answer, so cleanup runs.
- **Security:** `project.add` is already owner-only. The backend must still confirm that the owner may use that Space on that device.
- **Size/risk:** M, medium. **Confidence:** high for the refusal (run) and the missing cleanup (traced).

### 2. Compact does not work through the relay

- **Where:** `features/chats/useCompact.ts:18`; `chat.compact` is absent from `backendWorkspace.ts:97-154`. The buttons do not check for this (`chatProvider.ts:72`, `ChatView.tsx:103`).
- **Scenario:** a chat on a cloud device fills its context. The offered Compact action fails, so the chat cannot be compacted from here.
- **Deliberate?** No comment, test or document mentions it.
- **Proposal:** admit it with the same rights as `chat.send`. **Security:** no new authority.
- **Size/risk:** S, low. **Confidence:** high.

### 3. A closed terminal keeps reconnecting

- **Where:** `httpTransport.ts:1782-1802` asks `GET /v1/terminals` without `projectId` to learn whether the terminal still exists. The relay requires `projectId` (`backendWorkspace.ts:839-845`); the native route does not (`apps/daemon/src/http/terminals.ts:52-61`).
- **Local:** the tab closes. **Relay:** the check is refused, the answer becomes "unknown", and `reconnectingSocket.ts:82` never reports it gone.
- **Scenario:** close a terminal from another window, or restart the remote daemon. The tab shows "reconnecting" with no end.
- **Proposal:** pass the terminal's project to `openTerminal`. **Security:** none.
- **Size/risk:** S, low. **Confidence:** high for the refusal, high for the loop by reading.

### 4. "Also remove the worktree" makes deleting a chat fail

- **Where:** `features/chats/deleteChat.tsx:42`, `:115`. The relay allows the read that shows the checkbox (`backendWorkspace.ts:347`) but refuses `removeWorkspace` (`:161`).
- **Scenario:** tick the checkbox and confirm. The chat is not deleted at all.
- **Deliberate?** Once: `backendWorkspace.test.ts:466` and `backend-daemon-tunnel.test.ts:511` assert it. `workspace.remove` with chat deletion has since been admitted, so the reason no longer holds.
- **Proposal:** admit it; the daemon repeats its safety checks. **Security:** same authority as `workspace.remove`.
- **Size/risk:** S, low. **Confidence:** high.

### 5. Worktree setup and the comparison base of a folder cannot be saved

- **Where:** `project.updateFolder` is not admitted. It is sent by the setup dialog (`FolderWorktreesList.tsx:230`, `projectActions.ts:320`) and by the base picker in Changes (`changeComparisonBase.ts:41`).
- **Inconsistency:** the same base change inside a worktree works, because `workspace.setComparisonBase` is admitted.
- **Proposal:** admit it as owner-only. **Security:** it stores a setup command that later runs on the device; the owner can already open a terminal there.
- **Size/risk:** S, low. **Confidence:** high. Also reported as A3 in `settings-and-setup.md`; the Changes picker is an additional caller.

### 6. Move to root does not work through the relay

- **Where:** `AgentList.tsx:421`, `ArchiveButton.tsx:235`; `chat.promote` is not admitted.
- **Scenario:** Move to root on a nested chat shows an error. `chat.move` works.
- **Deliberate?** No comment, test or document mentions it.
- **Proposal:** admit it. **Security:** none. **Size/risk:** S, low. **Confidence:** high.

### 7. Files with a backslash or control character in the name cannot be opened or committed

- **Where:** `relativePath`, `backendWorkspace.ts:51-57`, used for file, Git and search paths. Native `checkPath` (`apps/daemon/src/git/changes.ts:674`) refuses only NUL and unsafe segments.
- **Scenario:** a Linux repository has `we\ird.ts`. Selecting it with other files makes the whole commit fail.
- **Proposal:** share one path check, and let the daemon judge the rest for its own platform. **Security:** keep refusing `..`, absolute paths and NUL; a Windows daemon must still refuse backslashes.
- **Size/risk:** S, medium. **Confidence:** high for the refusal, rare in practice.

### 8. A terminal can lose its screen or exit message when the link is slow

- **Where:** `openTerminalTunnel`, `apps/daemon/src/backend/worker/tunnel.ts:218-335`. If the 1 MiB window is full, `screen`, `busy` and `exit` frames are dropped. A dropped screen also clears `behind`, so it is not requested again. Native `SocketClient` always sends these frames (`http/terminals.ts:170-222`).
- **Scenario:** heavy output over a slow relay, then a stale or blank screen, or a finished shell that looks alive.
- **Proposal:** use one client class over a small "send, buffered amount, close" interface.
- **Size/risk:** M, medium. **Confidence:** medium: read, not reproduced.

## Settings that act only on this computer

These are not relay bugs yet, because the pages always address the local daemon. They still break the principle: agents on the other device follow values the user cannot see here.

| Setting | Caller | Relay |
| --- | --- | --- |
| Delegation, thread limits, workflow concurrency | `DelegationPage.tsx:427`, `:451`, `:471` | refused, no reason beyond the old rule |
| Worktree start, branch prefix | `WorktreeStartRow.tsx:37`, `RootStore.ts:5295` | refused, asserted by test |
| Memory, Autopilot profiles | `memoryDelivery.ts:109`, `:141`, `RootStore.ts:747` | refused |
| Keep awake | `MachinesPage.tsx:326-547` | refused, listed local-only |
| Archive retention, database size and compaction | settings pages | refused, listed local-only |

**Proposal:** add these pages to the device picker (`SettingsDaemonScope.tsx:17-22`) and admit the matching commands as owner-only. Keep-awake is the most useful one for a remote computer. **Size/risk:** M, medium. **Security:** owner-only; keep shutdown local.

## Parity matrix

"Relay" means the classifier's answer. SSH direct accepts everything the native daemon accepts, except HTTP-only routes, which the desktop proxy classifies too, and Space folder setup, which always uses the relay.

| Area | Requests | Native | Relay | Note |
| --- | --- | --- | --- | --- |
| Health, snapshots, events | health, snapshot, project snapshot, projects info, events | yes | yes | |
| Agents | list, models, sign-in terminal | yes | yes | |
| Chat history | chat and run items, history pages, tool images, prompt suggestion, workflow runs | yes | yes | |
| Drafts and read state | composer, new chat, annotation drafts, capture pins, annotation images, read marks, UI order | yes | yes | |
| Attachments, project icon | upload, read, delete | yes | yes | |
| Files | list, read, write, find, search, create, move, copy, delete, watch | yes | yes | path rules (7); writes 8 MiB, documented |
| Git reads | head, status, history, changes, file, viewed, branches, pull requests, folder | yes | yes | path rules (7) |
| Git writes | commit, discard, init, switch, branch create and delete, stash, viewed | yes | yes | path rules (7) |
| Git remote | fetch, pull, push, update, abort, merge, sync, publish, message, pull request, clone | yes | yes | owner |
| Git avatar | `/v1/git/avatar` | yes | **no** | deliberate: `backend-route-drift.test.ts`; falls back to initials |
| GitHub, GitLab, SSH key | setup, install, sign-in, hosts, access, key | yes | yes | owner |
| Terminals | create, close, stream, list with `projectId` | yes | yes | stream differs (8) |
| Terminals | list without `projectId` | yes | **no** | omission (3) |
| Servers | list, start, stop | yes | yes | |
| Worktrees | list, removal options, removal status, chat workspace, folder removal preview | yes | yes | |
| Skills, Briefback, MCP | list, probe, OAuth, provider config, install, update | yes | yes | owner |
| Git auto-sync, attribution, server update | read, set | yes | yes | owner |
| Space folders | discover, attach, place | yes | yes | relay only, fresh authorization per request |
| Power, archive retention, database, browser settings | read, set | yes | **no** | deliberate, listed local-only |
| Shutdown, browser control, folder trash, update prepare, backend-worker pairing, links and client trust | all | yes | **no** | deliberate, see below |

### Commands

56 of 76 command types are admitted.

| Command | Relay | Class |
| --- | --- | --- |
| all other `chat.*`, `run.*`, `workspace.*`, `agent.*`, `agents.*`, `skills.*`, `mcp.*` commands | yes | |
| `project.add`, `project.update`, `project.reorder` | yes | |
| `project.add` with `backend` | **no** | old rule, now breaks Add Space (1) |
| `chat.compact` | **no** | omission (2) |
| `chat.promote` | **no** | omission (6) |
| `chat.delete` with `removeWorkspace` | **no** | old rule (4) |
| `project.updateFolder` | **no** | old rule (5) |
| `project.delete` | **no** | old rule; no caller today: `deleteSpace.tsx:32` counts only local projects as "here" |
| `task.create`, `update`, `delete`, `archive`, `unarchive`, `comment.*` | yes | |
| any command with `assigneeUserId` | **no** | members belong to the backend |
| `task.label.*`, `task.attachment.*` | **no** | old rule; affects only a remote project not linked to a Space, since linked ones use the backend |
| `task.start`, `task.location.*` | **no** | old rule; the app does not send them |
| seven `settings.*` commands | **no** | old rule, see the settings section |

## Simplification without a user-visible bug

- **S1. One admission table.** Rules for a route live in the classifier, `OWNER_ONLY_ROUTES` (`http/routes.ts:149-166`), `INTERACTIVE_ROUTES` (`http/interactive-socket.ts:60`) and the native body schemas. Declare method, path, query, body, owner and lane once and derive the rest. This would have prevented 3 and 7. L, medium.
- **S2. One body check.** A relayed body is validated in `requestProxy.ts:185`, parsed in `worker/workspace.ts:147-153` and validated again in `tunnel.ts:158-172` or `:445`. Keep the worker's check as the authority and only size and route checks in the relay. M, medium: security sensitive, needs its own review.
- **S3. Deny commands by list, with a reason.** Admit every command type unless it appears in an explicit local-only list, as routes already do. A test then forces a decision for each new command. S, low. New commands must state whether they are owner-only.
- **S4. Same rule on SSH and relay.** Interactive frames over SSH skip the classifier while HTTP requests do not (`workspaceConnection.ts:610-614`). After S3 the sets should match, so support does not depend on the path. M.
- **S5. One file-watch socket.** `openFsWatchSocketTunnel` (`tunnel.ts:337-415`) repeats `fs-watch-socket.ts`. Fold it in with bug 8. S.
- **S6. Dead branches.** `BrowserControl.setDaemon(…, remote)` is only called with `false` (`index.ts:1001`). The daemon branch of the task attachment handler (`main/ipc.ts:240-247`) calls a route no daemon serves. S, low; keep the browser flag if remote browser work will use it.
- **S7. Two address-change paths.** The local daemon reports a new address through `daemonChanged` (`daemonLifecycle.ts:108`); an enrolled one keeps a stable loopback proxy and reports `onWorkspaceStatus`. A stable proxy for both would leave one reconnect path, at the cost of an extra hop for local work. L, maintenance only, not recommended first.

## Legitimate branches

- Space folder setup always uses the relay: it needs the Space grants of that moment (`workspaceConnection.ts:615-622`, `tunnel.ts:125-127`).
- Client trust codes, pairing and links are confirmed on the enrolled computer itself.
- Shutdown and update preparation belong to that computer's installer.
- Folder trash needs the desktop shell of that computer.
- Agent browser control is local; a remote one is refused by design (`apps/desktop/AGENTS.md:236`). Remote preview work is under way in `main/remote/browserSession.ts`.
- `workerScope` is read only for Space authorization (`http/backendWorker.ts:61`). The owner's relayed actor otherwise equals the local owner, so results match.
- Space folder routes share one handler for both callers, and Space setup shares `materializeSpaceProject`.
- `resolveDaemon` never falls back to the local daemon (`main/index.ts:1034-1044`); notifications carry `daemonId` through to the click.
- After sleep, main wakes backends, SSH and the local daemon together (`main/index.ts:1144-1151`).
- Relay stream and request limits, 1 MiB JSON and 8 MiB file writes are capacity limits.

## Suggested order

1. Admit `chat.compact`, `chat.promote`, `project.updateFolder` and `removeWorkspace`; fix the terminal check (2-6).
2. Fix Add Space, including its cleanup (1).
3. S3 with a test that every command and every `HttpTransport` request is admitted or listed with a reason.
4. Share the terminal and file-watch clients (8, S5).
5. Device picker for the remaining settings.
6. S1 and S2 with a security review.

Return the `requestId` in relay refusals in step 1, so the user sees the reason and the command is not repeated.

## How it was checked, and what was not

- A throwaway script ran the real `HttpTransport` with a fake socket and fed about 110 calls to the classifier and body validator, plus the command variants above.
- Not exercised by the script, compared by reading only: MCP OAuth calls, annotation draft state, read state and draft uploads, pull request archiving, Space folder calls.
- Not run: any test suite, a live relay, or a live SSH device. Bugs 1, 3 and 8 should be reproduced on one before the fix.
- `apps/desktop/src/main/backends/service.ts` and `remote/connection.ts` were read in part, around opening, direct SSH and reconnect.
