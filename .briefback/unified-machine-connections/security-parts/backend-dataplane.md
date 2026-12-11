# Security review: backend data plane (chats, tasks, GitHub, worker client)

Commit f0774a8dc, branch clowdy/dev. Read-only review for CLO-689. Scope: `apps/daemon/src/backend/` `chats.ts`, `chatSchema.ts`, `tasks.ts`, `taskSchema.ts`, `github*.ts`, `client.ts`, and the `store.ts`, `access.ts`, `machines.ts` and `server.ts` code they depend on (routing and authorization only).

## Summary

No Critical or High weaknesses and no launch blockers found in this scope. Every chat, task and GitHub route reaches its data through `store.spaceFor` (client: `canUseSpace` against an active Organization membership; worker: machine grant and owner still reaching the Space). Every SQL statement that takes input is parameterized, and the only interpolated names (`DELETE FROM ${table}` in `tasks.remove`) come from a constant list. Findings below are Medium and lower: least-privilege gaps for worker principals, a Space-wide griefing path through folders, missing hardening on the worker's HTTP client, and unbounded reads.

| Severity | Count |
| --- | --- |
| Critical | 0 |
| High | 0 |
| Medium | 3 |
| Low | 6 |
| Info | 3 |

## Findings

### DP-01 (Medium): any Space member can add a Git folder that blocks chat creation for everyone else, permanently
- Location: `chats.ts:177-205` (`createFolder`), `chats.ts:372-393` (`initialIdentities`), `server.ts:447-481`.
- Property: availability and integrity of shared Space state; least privilege (folder management is not admin-gated).
- Weakness: `createFolder` needs only Space membership (no Organization-admin role) and there is no update or delete route for `space_folders`. `initialIdentities` demands an identity for every folder with a `git` URL; a `team` identity needs a GitHub.com remote with a grant, and a `personal` identity is allowed only to the machine's owner (`chats.ts:389`). A member who adds a folder with a non-GitHub remote, or a GitHub repo that has no grant, leaves every non-owner member unable to create a chat in the Space (400/403), with no way to remove the folder.
- Precondition: one authenticated, non-malicious-looking member of the Space.
- Remediation: restrict folder creation (and add removal and rename) to Organization administrators, or add a per-Space "folders" permission; allow identity selection to skip folders that are not part of the chosen workspace; audit folder changes.
- Test to add: a non-admin member's folder creation is refused (or, if kept, a folder with no grant does not block other members' chat creation); folder delete is admin-only.
- Confidence: confirmed in code.

### DP-02 (Medium): a worker with a Space grant has full task-board write authority, not scoped to its own chat's task
- Location: `tasks.ts:73-88` (`actorOf` accepts worker principals), `tasks.ts:469-523` (`create`, `update`, `comment`), `tasks.ts:788-849` (`archive` with `cancel`), `tasks.ts:760-776` (`removeLocation`), `server.ts` task routes.
- Property: least privilege, blast radius of a compromised or prompt-injected agent.
- Weakness: any worker granted a Space can create, edit, re-status, re-assign, comment on, cancel and archive every unclaimed task in that Space, and read the whole board. Only claims, locations and chat-task links are bound to the worker's own machine and chats. The machine owner's agent runs untrusted repository content, so a prompt-injected agent can cancel or archive teammates' work or rewrite descriptions that other agents later act on (a second-order instruction channel).
- Precondition: a machine granted to the Space, an agent run on it.
- Remediation: scope worker task writes to the task(s) claimed or linked by its own chats, plus creation of new tasks and comments; require a human for cancel and archive of tasks the worker does not hold; mark agent-authored edits in the audit trail and rate-limit them.
- Test to add: a worker without a claim on task T gets 403 on `PATCH` status, assignee and `archive?cancel` for T, and succeeds for a task its chat holds.
- Confidence: confirmed in code (design choice, not a bypass).

### DP-03 (Medium): any member who can read and use a chat can approve tool requests on the machine owner's computer
- Location: `chats.ts:725-785` (`respond`), comment at `chats.ts:723-724`.
- Property: authorization of high-impact decisions; the machine owner's consent.
- Weakness: only `allow_always` is restricted to the machine owner. A plain `allow` of an approval card (shell command, file write) on a shared team machine can be given by any team member who can read the chat and use the machine. The machine owner is not asked and is not necessarily the person who triggered the request.
- Precondition: team chat on a team machine that is not restricted to the owner; a member with machine use.
- Remediation: make approvals default to the chat creator and machine owner, with a per-machine or per-Space setting naming who else may approve; record the deciding user on the approval item.
- Test to add: a non-owner, non-creator member's `allow` on an approval is refused when the policy is owner/creator only.
- Confidence: confirmed in code (documented behavior; flagged as a policy risk).

### DP-04 (Low): worker HTTP client does not refuse redirects and reads unbounded responses
- Location: `client.ts:77-90`.
- Property: credential handling and transport trust.
- Weakness: `fetch` to the backend sends `Authorization: Bearer <worker token>` without `redirect: 'error'`. A misbehaving or compromised backend host (or a TLS-intercepting hop on a user-supplied CA) can redirect the request; the token's exposure then depends on the runtime's cross-origin header stripping. The body is read with `response.json()` with no size cap. The URL itself is validated at enrollment (`validBackendUrl`: HTTPS or loopback HTTP), so there is no plain-text risk off-machine.
- Remediation: `redirect: 'error'`; cap the response size; keep the timeout.
- Test to add: a 302 from the backend URL makes `request` fail without a second request being sent.
- Confidence: confirmed in code (runtime redirect behavior not tested).

### DP-05 (Low): execution headers name a chat or run that is not verified for most worker task writes
- Location: `tasks.ts:73-88` (`actorOf`), `server.ts:171-176`, `tasks.ts:552-568` (`requireWorker`), `tasks.ts:714-740` (`addLocation`).
- Property: integrity of attribution and audit.
- Weakness: `x-clowdy-chat` and `x-clowdy-run` are validated for shape only. `actorOf` stores them in `createdBy` of tasks and comments without checking that the chat exists, belongs to the Space, or is pinned to the calling machine. `addLocation` stores the header chat ID unchecked as well (`claim` and `requireOwnChat` do check). A worker can therefore attribute its writes, and place task locations, under another chat's ID (of its own machine's Space grant only; it cannot reach other Spaces).
- Remediation: resolve the header chat once in `requireWorker` and `actorOf` (chat in this Space and on this machine), drop the field otherwise.
- Test to add: a worker sending another machine's chat ID in `x-clowdy-chat` gets 404/403 on comment and location writes.
- Confidence: confirmed in code.

### DP-06 (Low): GET chat items and task board have no result bound
- Location: `chats.ts:218-239` (`items`), `tasks.ts:222-246` (`board`), `chats.ts:187` (`list`), `chats.ts:421` (`reconcile` called from reads).
- Property: DoS resource bounds.
- Weakness: `items` returns every row after `seq` with no limit (each up to 900 KB, `MAX_ITEM`), `board` returns every non-archived task with five nested queries per task, and `list` and `get` run the global `reconcile` UPDATE and SELECT on every read. A long chat or a large board makes each poll heavy; a member who polls repeatedly (or an agent that creates tasks without a cap) can slow the single-threaded backend for everyone.
- Remediation: page `items` (limit and `nextAfter`), cap tasks and comments per Space and per actor, cap `chat_items` per chat, and move `reconcile` to the write path or a timer.
- Test to add: `items` with 10 000 rows returns one page; a Space refuses task creation past the quota.
- Confidence: confirmed in code.

### DP-07 (Low): a worker can publish any HTTPS URL as a task's "pull request" link
- Location: `tasks.ts:1180-1189` (`pullRequest`), `tasks.ts:714-740`.
- Property: input validation, phishing surface.
- Weakness: only `https:` without credentials is checked. A prompt-injected agent can attach an arbitrary external site, shown to teammates as the task's PR.
- Remediation: require `https://github.com/<owner>/<repo>/pull/<n>`, ideally for a repository granted to the Space; show the host in the UI.
- Test to add: `prUrl` on another host is refused with 400.
- Confidence: confirmed in code.

### DP-08 (Low): Git folder remotes are not limited by scheme or host
- Location: `chats.ts:177-205`.
- Property: input validation; protection of the machine owner's local files and personal credentials.
- Weakness: the check refuses a leading `-`, whitespace and embedded credentials, but accepts `file://` URLs, absolute local paths and any host. The backend sends the remote to every machine that takes a chat (`create` payload `folders[].git`). The `team` identity path is limited to GitHub.com remotes with a grant (`server.ts:466-474`; the worker re-checks the URL at `worker/github.ts:73-90`). The `personal` path uses the machine owner's own credentials and the URL as given, which I did not trace to the end in the worker (`worker/chats.ts:247`). Plausible: a member could point a team-visible folder at a local path or an unexpected host on the owner's machine.
- Remediation: allow only `https://` and `ssh://`/scp remotes to named hosts (GitHub.com for team identity), refuse `file://`, `ext::` and local paths on the backend and again on the worker.
- Test to add: `createFolder` with `file:///etc`, `/home/x/repo` and `ext::sh` returns 400.
- Confidence: plausible (backend side confirmed; worker use not fully traced).

### DP-09 (Low): GitHub authorization leases are stored for any member and cleaned only when another lease is minted
- Location: `github.ts:152-175` (`authorize`), `server.ts:301-305` (`POST .../github/authorizations`).
- Property: DoS resource bounds; defense in depth.
- Weakness: any member who can use a machine can create unbounded rows in `github_authorizations` (expiry 60 s, but deleted only on the next `authorize`). The returned bearer is useless to the member (execution requires the matching worker principal, `github.ts:178-185`), so there is no credential exposure, only table growth and a full-table `json_extract` scan on each call. There is also no per-user rate limit on `/github/execute` and chat creation, each of which mints a GitHub installation token.
- Remediation: delete expired rows on a timer, cap live leases per user and machine, rate-limit lease and execute routes, and consider removing the standalone authorizations route since `/github/execute` covers the flows.
- Test to add: more than N live leases per user returns `rate_limited`.
- Confidence: confirmed in code.

### DP-10 (Low): existence of a Space ID can be inferred by a non-member
- Location: `store.ts:610-626` (`spaceFor`).
- Property: information disclosure.
- Weakness: a missing Space answers `not_found` before access is checked, an existing Space the caller cannot reach answers `forbidden`. Space IDs are random UUIDs, so guessing is impractical; chats and tasks already answer `not_found` for foreign objects.
- Remediation: answer `not_found` for both.
- Test to add: a member of Organization A gets the same status for a real Space of B and a random ID.
- Confidence: confirmed in code.

### DP-11 (Info): private chats are visible to the Space through claims, locations and task links
- Location: `tasks.ts:197-220` (`task`), `chats.ts:477-481`.
- Weakness: a task started from a private chat exposes the chat ID, machine and the owner's absolute checkout path (`task_locations.path`) to every member of the Space on the board. The chat contents stay private.
- Remediation: hide chat ID and path for private chats from non-creators, or document it.

### DP-12 (Info): transcript content from a machine is trusted and unbounded in count
- Location: `chats.ts:870-990` (`ingest`).
- Weakness: a machine writes any item body (up to 900 KB, unlimited number) for chats pinned to it, and may attribute items to any user who has sent a command to the chat. This is the intended trust model (machine owner is trusted for its chats); the storage growth is bounded only by the machine. Rendering of stored item bodies is the client's concern.
- Remediation: per-chat and per-machine item and byte quotas.

### DP-13 (Info): task references are not validated against the Space's folders
- Location: `tasks.ts:342-349`.
- Weakness: `folderId` is only checked to be text; a reference can name a folder of another Space. No data is disclosed by this, since folders are read through Space-scoped routes. Integrity only.

## Areas reviewed with no findings

- Space isolation of tasks: `row()` always filters on `spaceId`; foreign tasks, labels, comments, claims and locations read as not found (`tasks.ts:128-139`, `commentRow`, `settleClaim`, `updateLabel`); dependency and parent references resolve inside the Space.
- Chat isolation: every client route goes through `member()` and `readRow` (Space + private visibility); a private chat of another user reads as `not_found`; edits are limited to the sender; fork of a private chat stays private; withdraw needs the command's own requester; all machine requests re-check machine use, the machine's Space grant and the owner's access (`machines.ts:405-420`).
- Worker principals are refused by chat client routes (`member()` requires `client`); worker-side ingest accepts entries only for chats pinned to the sending machine and only while its owner still reaches the Space (`chats.ts:870-880`).
- SQL: all values are parameters; no dynamic identifiers from input.
- GitHub: App key path comes only from deployment env, must be a private file; JWT signing stays in the backend; tokens are single-repository with exact permissions, verified against the response, revoked in `finally`, never persisted or placed in durable messages (`githubIssuer.ts`, `githubChannel.ts`); fixed GitHub API origin with `redirect: 'error'`, so no SSRF; leases are one-shot, bound to the worker machine, expire in 60 s and are rechecked before and inside token use; grants, installations and revision conflict checks are admin-gated and bound to the Organization (`github.ts:62-130`); repository and branch names are regex-validated and passed after `--`; error messages are fixed strings.
- Transport at this layer: Host allow-list, any `Origin` header refused (browser pages cannot reach the API or the worker socket), protocol header required, body limit 256 KB, WebSocket payload 1 MB, non-loopback bind requires TLS, worker URLs must be HTTPS or loopback HTTP, headers validated as short printable text, paths decoded safely and routes anchored.
- Error leakage: unexpected errors log only the error name and return a generic 500.

## Tests run (from `apps/daemon`, `bun test <file> --timeout 20000`)

All reported 0 failures. My shell wrapper did not capture the process exit codes, so exit status 0 is inferred from the "0 fail" summaries.

| File | Result |
| --- | --- |
| `test/backend-chats.test.ts` | 7 pass, 0 fail |
| `test/backend-tasks.test.ts` | 13 pass, 0 fail |
| `test/backend-github.test.ts` | 6 pass, 0 fail |
| `test/backend-github-channel.test.ts` | 5 pass, 0 fail |
| `test/backend-github-issuer.test.ts` | 12 pass, 0 fail |
| `test/backend-github-operations.test.ts` | 7 pass, 0 fail |
| `test/backend-github-onboarding.test.ts` | 2 pass, 0 fail |
| `test/backend-space-archive.test.ts` | 1 pass, 0 fail |

## Existing defensive coverage and gaps

Covered: Space isolation of tasks by id and key, private chat reads/sends/forks, history not granting execution, lease binding, one-shot use, expiry, grant revision, machine grant removal, admin-only GitHub configuration, no team fallback to personal Git, issuer error redaction, malformed headers and paths.

Missing negative tests (by search of test titles and assertions):
- A worker principal calling client-only chat and GitHub routes, and a worker writing tasks outside its claim (DP-02).
- Mismatched or foreign `x-clowdy-chat` on comment and location writes (DP-05).
- Cross-Space chat ID substitution (chat of Space A requested under Space B's path) for every chat route.
- A non-owner member's `allow` on an approval, and `allow_always` refusal (partly covered in the approvals test).
- Folder creation by a non-admin, hostile Git URL schemes and folder-induced identity blocking (DP-01, DP-08).
- `items` and `board` size behavior; lease and execute rate limits (DP-06, DP-09).
- `/github/execute` for a chat the caller cannot read or a machine they cannot use.
- Client redirect handling (DP-04).

## Not covered

Authentication, sessions, invitations and rate limits of sign-in (`auth*.ts`, `invitations.ts`), machine pairing and enrollment internals (`machines.ts` beyond the request authorization paths), settings, the web pages, the worker execution side (`backend/worker/*`) except where it re-checks GitHub scopes, `GitHubGitTransport` config isolation, schema migrations and at-rest file permissions of the backend database, Linux server packaging, and the desktop client. No code was edited and no network target was contacted.
