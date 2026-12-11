# Trust model, contract, and stages for enrolled machine parity

## Summary

Recommended: a **whole-machine environment for enrolled machines**, behind a **separate full-workspace grant**. The window treats an enrolled machine the way it treats an SSH environment today, with one difference: the path to the daemon is a backend-relayed loopback channel instead of an SSH tunnel. Scoped shared chats stay unchanged for members who hold only scoped access. Full trust is the explicit grant that unlocks the whole-machine environment. The relay enforces a route-class policy in the worker before any request reaches the daemon, because the daemon itself cannot tell users apart.

## Options considered

| Option | What it is | Verdict |
| --- | --- | --- |
| A. Per-surface backend contracts | Add scoped routes and UI for files, terminals, Git, servers, providers, one by one, the way chat was added | Rejected as the main path. Each surface needs a new op or route, a new authorization rule, and a parallel renderer data source, which duplicates the daemon's routes and the renderer's views. It is the right tool for a narrow scoped share, and it stays available for that. |
| B. Whole-machine environment over a backend relay | The window's `HttpTransport` points at a loopback relay in main; the relay carries the daemon's routes to the worker | Recommended. Reuses the transport, the daemon contracts, the views, the remote guards, and the SSH environment's lifecycle code (health, power proof, backoff, port hold, `daemonChanged`). The trust cost is the whole daemon, which the user has already accepted for full trust. |
| C. Relay in the renderer | The renderer holds the backend token and calls the relay | Rejected. The renderer is untrusted and the token would leave main; the existing rule keeps credentials in main. |
| D. Keep SSH and document it | Enrolled machines still need SSH for the workspace | Rejected by the task. It remains the path for hosts that are not enrolled. |

## Decisions the user owns (recommendations in brackets)

1. **Scope of full trust:** per member only [recommended for v1], or a team-wide option with its own confirmation that names every member it adds.
2. **Owner-only administration under full trust:** pairing, leaving backends, backend memberships, power and sleep changes, database compaction, browser site access and tool permissions, archive retention, attribution, GitHub and GitLab sign-in and host changes, provider credential changes [owner-only, recommended].
3. **Approvals:** may a full-trust member approve one-time write or shell requests on the owner's machine [allowed, but the decision is recorded with the deciding user, and the sharing text says so; the alternative restricts approvals to the owner, as WDD-01 suggests].
4. **Servers and previews:** in the first enrolled release [no; a later stage with its own review, because the port relay is a new network path].
5. **Chat attribution in the whole-machine view:** the daemon has no user identity, so chats made there are the machine's, and the relay session is recorded in backend audit with the user ID [recommended].
6. **Space grants on unshare:** delete them, instead of letting a re-share reactivate them [recommended; this changes existing behavior and needs the user's approval].

## Confirmation text for sharing (content to decide, not final copy)

The sharing dialog for full trust must state, in plain words, what the member gets: access to the machine's OS account, so its files, Git repositories and credentials, provider logins, the GitHub identity used by the machine, its terminals, its running processes and its environment variables; agents run as that account; the member can approve requests that run commands on it. It must also say what the member does not get: the owner's backend account, other members' chats, and machine administration. It needs an explicit "I understand" step, a version number for the text, and a way to revoke at any time. (UI copy rules: sentences without a period when they are a single sentence; keep periods for two or more sentences.)

## Route classes (the policy the worker enforces)

- **Class S, scoped:** the existing backend contracts (chat, Space, folder, task link). Not relayed; unchanged.
- **Class W, workspace:** the daemon routes a full-trust member may use: projects, files, file watch, Git reads and writes, worktrees, chat commands, runs and streams, terminals, agents read and sign-in terminal, tasks, docs, skills, search, attachments.
- **Class O, owner:** machine administration listed above. Owner only, even under full trust.
- **Class X, never relayed:** `/v1/backend-worker/*`, any route not in the table, anything that sets the daemon's own token or listener, arbitrary port forwards, and raw process execution outside the existing terminal and server routes.

Implementation rule: the table is an explicit map from route pattern to class. The default is deny. A test fails when a route in `ROUTES` has no class. Each class is checked by the worker before the local call.

## Contract (proposed names, not yet implemented)

Backend (`apps/daemon/src/backend`):

- `GET /v1/machines/:id/workspace`: the caller's workspace state for the machine (`none`, `granted`, `owner`, `unavailable`), and whether the worker advertises the workspace capability.
- `PUT /v1/machines/:id/workspace-grants/:userId` and `DELETE`: owner only; the PUT body carries the confirmation text version. Writes an audit row.
- `POST /v1/machines/:id/workspace-sessions`: returns a short-lived session ID (for example 60 s to open) for a relay connection.
- `GET /v1/machines/:id/workspace/relay` (WebSocket upgrade) carries the relay frames described below. Separate from the worker's control socket.

Worker (`apps/daemon/src/backend/worker`):

- `hello` capabilities gain `workspace: true` only when the daemon's relay handler is running.
- A second outbound WebSocket `GET /v1/worker/workspace` opened on demand per session, or one multiplexed socket with per-session flow control. Separate from the durable request channel so streams do not block receipts and the transcript outbox.
- The worker maps each session to an actor (`userId`, `owner`, `workspace`), checks the route class, strips backend headers, and calls the daemon at `http://127.0.0.1:<port>` with its own daemon token and `Host: 127.0.0.1`.

Desktop main (`apps/desktop/src/main`):

- A loopback listener on `127.0.0.1` on a free port with a random per-session secret; the window receives `{ url, token: secret }` through the existing `getDaemon` path, never the backend credential.
- The relay client sends backend requests with the backend session in main, through a streaming client separate from the buffered `BackendService` lanes (no 8 MB buffer, no 15 s timeout for streams).
- Reuse `RemoteConnection` lifecycle (`connection.ts`): health check through the relay, `/v1/power` as the token proof, reconnect backoff 1 s to 30 s, `holdLoopbackPort`, and `daemonChanged` when the daemon restarts. The environment record holds the backend connection ID and the machine ID, and no address or secret.

Relay frames (over the dedicated WebSocket): `open { streamId, method, path, headers (allowlisted), upgrade? }`, `body { streamId, chunk }`, `end { streamId }`, `head { streamId, status, headers }`, `data { streamId, chunk }`, `close { streamId, reason }`, `credit { streamId, bytes }` for flow control, and `session-closed { reason }`. Caps: concurrent streams per session (for example 32), body chunk size, a total body limit per request equal to the daemon's largest route body, and idle timeouts that match the daemon's SSE heartbeat.

## Reconnect, revocation and failure rules

- **Reconnect:** a lost relay socket is retried with backoff; the window keeps its port held, so nothing else answers the token-bearing retries. A restarted machine daemon changes its token and port: the window is told through `daemonChanged`, and the runs it interrupted are shown as such (the existing notice).
- **Machine offline:** the Unreachable page names the machine and offers the other environments or "This computer"; no fallback happens silently, as the existing `daemonSource` rule requires.
- **Access revoked:** the backend closes every relay session of that user and machine at once (registry hook in `revoke`, `update`, membership removal, account disable, grant removal), and re-checks on a timer as a second line. The window shows "Access to this machine was removed" and stops retrying, like the existing `auth` classification.
- **Worker side:** on a backend `session-closed`, the worker ends its daemon-side streams for that session; it never keeps a stream after its session ends.
- **Stale tokens:** a backend credential that expires or is rotated ends the relay; the window does not hold it.

## Stage boundaries (recommended)

- **Stage 0, decisions and copy:** the user settles the decisions above; the sharing text is drafted and reviewed; the route-class table is written as a spec. No code.
- **Stage 1, backend grants:** `workspace` grant table and owner routes; audit rows; grant removal on unshare, unpair, membership removal and account disable; the Space-grant fix; daemon `bun test` for each path. No relay yet.
- **Stage 2, worker policy and local relay handler:** the route-class table with an exhaustive test over `ROUTES`; header rules; session actor mapping; forwarding to the local daemon. Tested against a disposable daemon fixture, with a fake relay client.
- **Stage 3, transport:** backend relay endpoint, worker relay socket, desktop loopback listener and streaming client; `enrolled` environment kind reusing `RemoteConnection`. Verified with health, power, SSE, WebSocket echo and revocation on fixtures. No new UI beyond connect.
- **Stage 4, UI:** the sharing dialog with the confirmation step; the environment entry on the Machines page; the revoked and offline states; no SSH prompts for enrolled machines. Verified in a disposable window and screenshots.
- **Stage 5, parity fixes:** the Relay rows of the matrix, checked one by one on a disposable enrolled machine; and, separately, servers and previews only if the user decides so, with their own review.
- **Stage 6, integrated review:** independent defensive review of the trust model and route classes; disposable local and remote acceptance (below); records in `.briefback/enrolled-machine-parity/`.

## Verification criteria (concrete)

Authorization and revocation, on disposable fixtures with at least three accounts (owner, full-trust member, scoped member), one backend, one local worker, and one remote worker:

1. Personal machine: a member who is not granted gets `not_found` for every relay route, the session open, and the machine listing.
2. Scoped team share (no full grant): the member can still send Space chat messages where the Space is granted, and gets refused for every workspace route.
3. Full grant: the member opens a relay session; files, terminal, Git status and a chat command succeed; an owner-only route returns `forbidden`; a class X route returns `not_found`.
4. Revocation during use: remove the grant, then the membership, then disable the account, then unshare the machine, then unpair it. Each time the live SSE and WebSocket streams end within the target latency (for example 5 s), the window shows the removal, and no request succeeds afterward.
5. Re-share does not reactivate Space grants removed on unshare (after Stage 1).
6. Worker refuses a relay session without an explicit workspace flag, even when the backend sends a request with the owner flag.
7. Relay hygiene: backend `Authorization`, cookies and `Host` never reach the daemon; `..`, encoded slashes and dots, and unknown paths are refused; a request to a loopback port other than the session's is impossible; a second local process cannot use the relay port without the session secret.
8. Streaming: an SSE stream delivers an event within the daemon's heartbeat without buffering; `Last-Event-ID` resume works after a relay reconnect; a large upload within the daemon limit succeeds and one over it fails with the daemon's error.
9. Reconnect: kill the relay socket, kill the worker process, restart the machine daemon (new token and port), and suspend the desktop. Each case returns to a connected window without a local fallback, or shows the Unreachable state with the environment named.
10. Parity: every Relay row of the matrix passed on the disposable enrolled machine, with a note of the path and the environment name. Rows marked Guard or Local stay unavailable, with the existing message.
11. Local behavior: this computer's window is unchanged when no enrolled environment is selected (existing daemon tests and a launch check).
12. Commands: where a check runs, record the exit code and what was not checked. No full monorepo suite outside autopilot; the project's rule is focused checks per stage plus the integrated run at the end.

## Open questions

- Exact latency target for revocation, and whether it is measured against the backend registry or the worker.
- Whether the relay should reuse one multiplexed socket or open one per session (the trade-off: per-session isolation and simpler accounting, against fewer sockets).

## Assumptions and limits

- The design assumes the daemon's route table is the complete list of what the relay must carry, and that no daemon route depends on the OS account of the desktop (not verified for every route).
- No code, test or live check was run. The security findings cited (WDD-01, WDD-02, WDD-03, DP-03) come from an untracked review in this worktree; they are not re-verified here.
- The sharing copy is a content plan, not final product copy.
