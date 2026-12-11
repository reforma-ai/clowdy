# Backend route-by-route authorization audit

Revision: `f0774a8dc` (branch `clowdy/dev`), read-only review, part of `CLO-689`. Continues `backend-authn-authz.md`, which covered `auth.ts`, `authHttp.ts` (authentication side), `access.ts`, `network.ts` and `web.ts`. This part covers `server.ts` routing and the services it delegates to: `machines.ts`, `invitations.ts`, `admin.ts`, `settings.ts`, `store.ts`, and the authorization entry points of `chats.ts`, `tasks.ts` and `github.ts`.

No host was contacted, nothing was exploited or reproduced, no source was changed. Findings are traced in code; none was executed as an attack.

## Summary

| ID | Severity | Title |
| --- | --- | --- |
| RA-1 | Medium | Invitations outlive the authority of the administrator who issued them |
| RA-2 | Medium | Machine identity is inherited on a non-secret `machineKey`, across owners after removal |
| RA-3 | Low | Credential reset "for recovery" leaves browser sessions and the password in place |
| RA-4 | Low | Server administrator and worker bearers never expire, cannot be rotated, and the admin bearer works on every listener |
| RA-5 | Low | No quotas or rate limits on authenticated writes; several tables grow without bound |
| RA-6 | Low | Transcript ingest ignores Space grant revocation |
| RA-7 | Info | Space existence oracle (`not_found` vs `forbidden`) |
| RA-8 | Info | Raw GitHub lease secret returned to clients that cannot use it |
| RA-9 | Info | Loopback `Host` names accepted on non-loopback listeners |
| RA-10 | Info | Malformed escape in `/v1/users/:id/setup` returns 500 |

No Critical or High finding, no launch blocker. RA-1 and RA-2 should be fixed before a multi-user deployment where people leave Organizations or hand machines on.

## Findings

### RA-1 Medium: Invitations outlive the authority of the administrator who issued them

- **Location:** `apps/daemon/src/backend/invitations.ts:52-111` (`issue` returns the bearer token to the issuer), `invitations.ts:144-170` (`accept`), `invitations.ts:171-203` (`register`); `apps/daemon/src/backend/store.ts:330-421` (`setMembership`) and `store.ts:443-470` (`setUserDisabled`) never touch `invitations`.
- **Property:** revocation of privilege, least privilege (membership changes must remove derived capabilities).
- **Weakness:** An Organization administrator may issue invitations, including `role: 'admin'`, and receives the raw token. The `invitations` row records no issuer. `accept` and `register` check only that the token is pending and unexpired, then call `setMembership` with a synthetic server-admin principal (`invitations.ts:151`). When the issuing administrator is demoted, removed from the Organization or disabled, their pending invitations stay valid for up to 7 days (`invitations.ts:78`). Preconditions: an administrator who kept tokens they issued and is later demoted or removed. They can then accept an admin invitation with their own account (the `membership` check at `invitations.ts:149` passes once they are no longer a member) or register a new account through `register`, and hold admin in the Organization again. Other administrators can see and revoke the invitation in the list, but nothing prompts them to.
- **Context:** `setMembership` says "Only the server administrator adds people for now" (`store.ts:359-360`), yet invitations let Organization administrators add people. That is the design, and it makes this capability the main way people join.
- **Remediation:** Store `issuerUserId` (null for the server administrator). At `accept` and `register`, require that the issuer is still an active administrator of the Organization. When `setMembership` removes or demotes an administrator, or `setUserDisabled` disables one, revoke their pending invitations in the same transaction and audit the revocation. Optionally limit admin-role invitations to the server administrator, or require a second administrator to confirm them.
- **Suggested test:** Org admin A issues an admin invitation. The server administrator then removes A, and separately demotes A. Accepting with A's account and registering a new account with the token must both fail, and the invitation's state must read `revoked`. Also: disabling A revokes A's pending invitations.
- **Confidence:** confirmed in code (traced; not executed).

### RA-2 Medium: Machine identity is inherited on a non-secret `machineKey`, across owners after removal

- **Location:** `apps/daemon/src/backend/machines.ts:177-238` (`pair`), especially `:197-221`. `apps/daemon/src/backend/chats.ts:917-926` (`ingest`). `apps/daemon/src/backend/tasks.ts:788-797` (`removeLocation`) and `:1136-1150` (`updateLocation`). Key origin: `apps/daemon/src/backend/worker/store.ts:91` (one random UUID per worker, the same for every backend). It is printed by `worker/main.ts:20` and `worker/cli.ts:38` and sent to every backend in `worker/pair.ts:57`.
- **Property:** identity binding, isolation between accounts, integrity of chat history.
- **Weakness:** `/v1/pair` is authenticated only by the pairing code. Which machine record the new credential binds to is decided entirely by the body's `machineKey`, a value the worker shares with every backend it pairs with and prints to its logs. Three consequences:
  1. **Across owners after removal.** When a machine is removed (`revokedAt` set), a later pairing by any user with the same `machineKey` takes the old row, its `id` included, and changes `ownerUserId` (`machines.ts:215-221`). Chats, task locations and history stay keyed to that `id`. `ingest` accepts transcript entries for a chat when `chat.machineId` matches and the *current* owner reaches the Space (`chats.ts:924-926`). So the new owner's worker can add items to the former owner's chats in any Space the new owner reaches, private chats included, and can blank items with `truncate` entries (`chats.ts:944-957`). Once it gets a grant to that Space, it can also edit or remove the task locations the old machine recorded (`tasks.ts:793`, `:1148`). This also happens without bad intent, when a machine is handed to a colleague: the worker's local outbox and chat links (`worker/store.ts` `chat_links`, `transcript_outbox`) still name the old chats.
  2. **Same owner, active machine.** A pairing code of owner O redeemed with the `machineKey` of O's active machine M takes over M: the old credentials are dropped (`:229`), the live connection is closed (`server.ts:830`), and the newcomer keeps M's team sharing, restriction list and Space grants (`:206-214`). A leaked pairing code normally yields only a new personal machine with no Spaces. With M's key it yields M's grants and the teammates' chat requests routed to M.
  3. **Oracle.** The `conflict` detail "The machine is paired with another user" (`:201-205`) tells a code holder that a key is in use by someone else.
- **Remediation:** Treat machine identity as a proof, not a label. Give the worker a per-backend keypair, or a per-backend secret it never prints. Re-binding to an existing active row should require that proof (a signature over a server challenge, or the current worker credential). Never reuse a machine `id` across owners: re-pairing a removed row, or pairing for a different owner, creates a new `id` and leaves the old chats unreachable to the new worker. In `ingest`, also require an active `machine_grants` row for the chat's Space and a pairing epoch that matches the chat's creation. Return the same `unauthorized` answer for a key conflict as for a bad code.
- **Suggested test:** Pair W as Alice, create a private chat on it, and remove the machine. Pair the same `machineKey` as Bob, who is a member of the Space. Expect a new machine `id`, and expect `ingest` and `truncate` from Bob's worker for Alice's chat to change nothing. Separately: with Alice's code and the key of Alice's active machine, but without the proof, pairing must not inherit the grants or sharing.
- **Confidence:** confirmed in code for the pairing and ingest paths (traced; not executed). The practical risk depends on how widely `machineKey` is exposed; its value is not secret by design.

### RA-3 Low: Credential reset "for recovery" leaves browser sessions and the password in place

- **Location:** `apps/daemon/src/backend/store.ts:471-485` (`resetCredential`), reached by `POST /v1/users/:id/credentials` (`server.ts:334-338`) and `admin.ts` `credential-reset`. Compare `auth.ts:107-119` (`revokeAll`), which `setup` uses.
- **Property:** completeness of revocation during incident response.
- **Weakness:** The method is documented "for recovery: every member credential of the account is revoked". It deletes only `client` bearer rows. `browser_sessions` (7-day cookie), pending `desktop_authorizations` and the account password survive. A party holding a stolen browser session or the password keeps access, and can authorize a new desktop sign-in through `/auth/desktop/authorize`, which mints a new bearer. Precondition: an operator who uses `credential-reset` instead of `account-recover` after a compromise.
- **Remediation:** Have `resetCredential` call the same revocation as `revokeAll` (browser sessions, desktop authorizations, client bearers) in one transaction, or rename it to a plain rotation and make `account-recover` the documented recovery path. Audit what was revoked.
- **Suggested test:** Log a browser session in, call `resetCredential`, and expect the session to be refused and pending desktop authorizations to be gone.
- **Confidence:** confirmed in code.

### RA-4 Low: Server administrator and worker bearers never expire, cannot be rotated, and the admin bearer works on every listener

- **Location:** `apps/daemon/src/backend/store.ts:216` (bootstrap admin), `store.ts:227-237` (`issue`: only `client` gets a `credential_lifecycle` row), `store.ts:244-247` (expiry is checked only where a lifecycle row exists). `apps/daemon/src/backend/server.ts:833-835` and `:881-883` (the same `fetch` and principal handling serve the opt-in network listener). `apps/daemon/src/backend/admin.ts:7-12` (the CLI sends the admin bearer to `endpoint.url`).
- **Property:** credential lifetime, least privilege per transport.
- **Weakness:** The `admin` principal has full authority (create users, reset credentials, bind GitHub installations, issue pairings for anyone) and no expiry. No route rotates it: it is replaced only by deleting the database. Worker bearers also never expire and rotate only by re-pairing. Nothing ties the admin principal to the loopback listener, so a copied `local-credentials.json` admin token works through the TLS network listener and the server package's public address. On a server install, `endpoint.url` is the public name, so the CLI itself sends the admin bearer over the network path (TLS).
- **Remediation:** Accept `admin` principals only on the loopback primary listener: pass the listener into the request handler and have the CLI use loopback or a Unix socket. Add an admin-token rotation command. Give worker bearers a lifetime with refresh on `hello`, or rotate them on reconnect.
- **Suggested test:** With a network listener started, the admin bearer gets 403 on `/v1/users` there and 200 on loopback. A rotated admin token makes the old one return 401.
- **Confidence:** confirmed in code. The impact depends on how well `local-credentials.json` (0600, `main.ts:31`) is protected.

### RA-5 Low: No quotas or rate limits on authenticated writes; several tables grow without bound

- **Location:** `apps/daemon/src/backend/server.ts:810-866` (no throttling in front of bearer routes or `/v1/pair`). `machines.ts:162-174` (any client creates unlimited pairings; expired rows are pruned only when a new one is made). `machines.ts:422-480` (`createRequest`: any user allowed on a machine stores up to 64 KB per request, `MAX_PAYLOAD`, with unique ids, no cap on pending requests, and `machine_requests` is never purged; results up to 256 KB, `:584-599`). `machines.ts:247-253` (`list` loads every machine row and filters in JavaScript, per call). Comments, chat items and audit events also lack per-principal caps.
- **Property:** availability and resource bounds.
- **Weakness:** An authenticated member, or a worker holding its own credential, can grow the database and the machine's queue without limit. Requests are re-scanned on every flush (`outgoing`) and on every chat read (`reconcile`). `/v1/pair` has no attempt limit, which is acceptable only because codes carry 128 bits (`machines.ts:169`).
- **Remediation:** Per-principal rate limiting in `fetch`, keyed on the credential hash, with `rate_limited` already mapped to 429. Caps on live pairings per user and pending requests per requester and machine. A retention sweep for settled `machine_requests`. A SQL filter for `list`.
- **Suggested test:** The N+1st pending request from one requester to one machine gets 429 or `conflict`. Settled requests older than the retention window are removed.
- **Confidence:** confirmed in code (absence of limits). Impact is resource exhaustion by an already-authorized party.

### RA-6 Low: Transcript ingest ignores Space grant revocation

- **Location:** `apps/daemon/src/backend/chats.ts:917-926`. Compare `machines.ts:407-412` (`allowed` requires `machine_grants`) and `store.ts:624-631` (`spaceFor` for workers).
- **Property:** consistency of the grant boundary.
- **Weakness:** When an owner revokes their machine's grant for a Space (`setSpaceGrant(..., false)`), requests stop and task routes refuse the worker. `ingest` still accepts items and truncations for that Space's chats as long as the owner is a member. The writer is the owner's own machine, so the impact is limited to Space history changing after the owner withdrew the machine.
- **Remediation:** Require the grant in `ingest`, or allow only the tail of requests that were delivered before the revocation.
- **Suggested test:** Revoke the grant, then `ingest` an item and expect no new `chat_items` row.
- **Confidence:** confirmed in code. This may be partly intended; the comment names only Space access.

### RA-7 Info: Space existence oracle

- **Location:** `apps/daemon/src/backend/store.ts:614-620` (`spaceFor`: `not_found` for an unknown Space, `forbidden` for an existing one the caller cannot reach). Every Space-scoped route goes through it.
- **Weakness and remediation:** This differs from the "existence is not disclosed" rule in `tasks.ts:174`, `machines.ts:113` and `chats.ts:217`. Space IDs are random UUIDs, so the impact is negligible. Return `not_found` in both cases.
- **Confidence:** confirmed in code.

### RA-8 Info: Raw GitHub lease secret returned to clients that cannot use it

- **Location:** `server.ts:289-293` and `github.ts:156-187`.
- **Weakness and remediation:** `POST /v1/spaces/:id/github/authorizations` returns `authorization`. It can be redeemed only by `github.execute` with a worker principal equal to `lease.machineId` (`github.ts:202-208`), and nothing exposes `execute` on a route, so it is not usable today. If a worker-facing redemption route is added later, it becomes a bearer handed to a client. Return only the lease metadata, or drop the route if no client needs it.
- **Confidence:** confirmed in code.

### RA-9 Info: Loopback `Host` names accepted on non-loopback listeners

- **Location:** `server.ts:785-790` (`isLoopbackHost(host)` passes before the allow-list).
- **Weakness and remediation:** On a TLS listener on `0.0.0.0`, `Host: localhost` is accepted. Browsers cannot exploit this: DNS rebinding sends the attacker's name, the API refuses any `Origin`, and bearers are not ambient. It only widens the Host allow-list beyond what the operator configured. Accept loopback names only on loopback listeners.
- **Confidence:** confirmed in code.

### RA-10 Info: Malformed escape in `/v1/users/:id/setup` returns 500

- **Location:** `server.ts:841-843` (`decodeURIComponent` outside the `try` that maps it to `invalid`, unlike `:855-859`).
- **Weakness and remediation:** A malformed `%` escape becomes a generic 500 with no detail. There is no leak, only a wrong status and log noise. Use the same guarded decode.
- **Confidence:** confirmed in code.

## Areas reviewed with no finding

- **`createPairing` and `ownerUserId`** (`machines.ts:162-174`): only the server `admin` principal may name an owner. The owner is checked to exist and be active. For clients the body's `ownerUserId` is ignored and the owner is the caller. Workers are refused (`client()`).
- **Pairing codes:** 128-bit random, stored as SHA-256, a 10-minute TTL enforced in SQL, single use (deleted in the same `immediate` transaction that issues the credential), and the same `unauthorized` answer for unknown, spent and expired codes. Re-pairing drops older worker credentials (`dropCredentials`) and closes the live socket.
- **Machine management:** `update`, `revoke` and `setSpaceGrant` require the owner or the server administrator (`owned`). Sharing is limited to teams the owner belongs to, and allowed users to team members. A grant never exceeds the owner's Space access. A removed machine has its credentials dropped and its claims, grants and open requests failed. A disabled owner's worker is refused at `authenticate` and disconnected (`server.ts:322-332`).
- **Machine requests:** `chat.*` operations are refused on the generic route. Idempotency and reads are scoped by `(machineId, requesterUserId, id)`. Every request is re-authorized before delivery (`outgoing`). Worker `ack` and `result` are scoped by `machineId` and settle once. Payload and result sizes are capped.
- **WebSocket `/v1/worker/connect`:** GET only, worker principal only, after the Host, Origin (any `Origin` refused) and protocol guards. Upgrade data carries only the authenticated `machineId`. Messages are dropped unless the socket is the machine's current one, with a 1 MB payload cap and a 60 s idle timeout.
- **Invitations (other than RA-1):** 256-bit tokens stored hashed, input capped at 128 characters, single use, expiry and revocation enforced, admin invitations forced to All Spaces, selected Spaces checked against the Organization, issuing and listing restricted to Organization administrators, an existing member refused, and registration race-safe (re-checked inside the write).
- **Last-admin protections:** `setMembership` (demotion or removal inside the write lock) and `setUserDisabled` both keep at least one active administrator. An Organization administrator cannot add new memberships directly, and cannot probe user IDs before the team check.
- **`admin.ts`:** reads `local-credentials.json` (written 0600 with `wx` and fsync, `main.ts:28-41`). It has no credential-creation logic of its own; everything goes through the admin-only routes.
- **Settings:** the `user` scope is always the caller. `team` and `space` reads require membership (Space access for `space`). Writes require an Organization administrator and a writable Space, with revision compare-and-set. The schema (`backendSettingsSchema`) carries no secrets. Workers read only `resolved`, as their owner.
- **`store.ts` persistence:** bearer tokens are 256-bit and stored as SHA-256 (adequate for high-entropy secrets). The data directory is forced to 0700, upgrade backups are 0600 and `endpoint.json` is 0600. The SQLite file itself takes the umask, but it sits inside the 0700 directory. Audit reads by an Organization administrator are scoped and redacted to their own Organization.
- **Tasks and chats routes:** every entry point goes through `spaceFor` (`actorOf`) or `member` (`readRow`). Rows are looked up by `(spaceId, id)`. Private chats are visible only to their creator. Deletions and labels are for members only. Worker locations and claims are limited to their own machine and to chats pinned to it. A chat's machine, taken from the body, is re-authorized through `machines.get` and `createRequest`. Retried command IDs must match.
- **GitHub routes:** installation binding is admin only. Grant edits need an Organization administrator and a writable Space. Leases re-check the actor's machine use, the machine's grant, the installation-to-team binding and the revision on issue, redeem and use. The repository is pinned to the folder's remote in `/github/execute`.
- **Unauthenticated surface:** before a bearer, only the static pages, `/auth/*` (first part) and `POST /v1/pair` respond, plus a 426 for a protocol mismatch. Unknown `/v1` paths answer 401 before 404, so routes are not enumerable. 500s carry `internal` only, and the log records the error name only.
- **Body and header limits:** `maxRequestBodySize` is 256 KB, a body is read only after authentication and route match, and `x-clowdy-chat`/`x-clowdy-run` are limited to 200 printable characters.

## Tests run

From `apps/daemon`, each run on its own:

| Command | Exit | Result |
| --- | --- | --- |
| `bun test test/backend-machines.test.ts --timeout 20000` | 0 | 10 pass |
| `bun test test/backend-invitations.test.ts --timeout 20000` | 0 | 5 pass |
| `bun test test/backend-settings.test.ts --timeout 20000` | 0 | 8 pass |
| `bun test test/backend-browser-admin.test.ts --timeout 20000` | 0 | 4 pass |
| `bun test test/backend-worker-routes.test.ts --timeout 20000` | 0 | 6 pass |
| `bun test test/backend.test.ts --timeout 20000` | 0 | 5 pass |

## Negative-test inventory

Present:

- `backend-machines`: another user and unknown ids get 404 on a machine; a worker gets 403 on `GET /machines` and `POST /pairings`; a spent or expired code is refused; a worker bearer is refused on member routes and after removal; non-owner `PATCH` gets 403/404; sharing with a team the owner is not in is refused; restriction and grant changes flip access; a requester sees only their own requests; a key already paired with another active owner gets a conflict (`:219`); cross-backend isolation holds.
- `backend-invitations`: revoke in the wrong Organization, use after revocation and after expiry, a member cannot issue or list, selected Spaces from another Organization are refused, an existing member cannot accept, and the registration race has one winner.
- `backend-settings`: members cannot edit policy, removal revokes reads at once, no cross-backend reads.
- `backend-browser-admin`: the directory shows only the account's own Spaces; policy edits need current admin authority; foreign administration of an archived Space is blocked; AI profiles follow exact Space authority.
- `backend.test.ts`: membership removal revokes Space and assignee access; identities do not cross instances.
- `backend-worker-routes` covers the worker's own local routes (pair, state, link, redirect refusal, answer size cap), not the backend's.
- Elsewhere: `backend-chats.test.ts:644` (withdrawing a teammate's command is refused), `backend-access.test.ts` (grant outside the owner's access; ingest after the owner loses the Space).

Missing (suggested):

- A client `POST /pairings` with another user's `ownerUserId`: the owner must be the caller.
- Admin pairing for a disabled or unknown user.
- Re-pairing a removed machine's `machineKey` as a different user (RA-2), and same-owner takeover without proof.
- An invitation used after its issuer was demoted, removed or disabled (RA-1).
- `resetCredential` ending browser sessions and desktop authorizations (RA-3).
- The admin bearer on the network listener, and rotation (RA-4).
- Quotas and 429 on request and pairing floods (RA-5); a body over 256 KB on `/v1` routes.
- `ingest` after grant revocation, and from a machine the chat is not pinned to (RA-6).
- Org admin of Organization A calling `POST /v1/memberships`, `/v1/audit?teamId=` or `/v1/teams/:B/settings` for Organization B (the code is correct; no direct test in these files).
- A worker principal on `PUT /v1/spaces/:id/settings`, `/v1/users`, `/v1/memberships` and the `DELETE`/label task routes.

## Not covered

- The worker's own HTTP surface and execution of delivered operations (`worker/`), deployment and systemd (separate part `worker-deployment.md`), the desktop SSH path (`desktop-ssh.md`).
- The deep logic of `chats.ts` fork, edit and respond, and `tasks.ts` `apply` validation, beyond their authorization entry points.
- `githubIssuer.ts` and `githubChannel.ts` token handling on the wire.
- The full test suite, runtime behaviour under load, and any live or remote target.

## Appendix: route table

Guards in front of every `/v1` route (`server.ts:810-848`): the `Host` must be loopback or allow-listed; any `Origin` is refused (403); `x-clowdy-backend-protocol` must match (426); then a bearer is required (401), and `store.authenticate` refuses expired client bearers, disabled accounts and workers whose owner is disabled. Principals: **C** = member client, **W** = machine worker, **A** = server administrator bearer.

| Method | Path | Principal | Check performed (service) | IDs from actor vs request |
| --- | --- | --- | --- | --- |
| GET/HEAD | static pages | none | allowed host, exact paths (`web.ts`) | n/a |
| * | `/auth/*` | browser session / none | first part (`authHttp.ts`); invitation routes below | session user |
| POST | `/auth/invitations/inspect` | none (token) | pending token | token |
| POST | `/auth/invitations/register` | none (token) | pending token, registration reservation, re-check in write | token; role from row |
| POST | `/auth/invitations/accept` | browser session | active user, pending token, not a member | `session.userId` |
| GET/POST | `/auth/invitations` (list/issue) | session | `assertTeamAdmin(teamId)` | teamId from body/query, checked |
| POST | `/auth/invitations/revoke` | session | `assertTeamAdmin`, `id AND teamId` | checked |
| GET/POST | `/auth/members` | session | `assertTeamAdmin` / `setMembership` | checked |
| POST | `/auth/spaces`, `/auth/spaces/update` | session | `assertTeamAdmin`, Space belongs to team | checked |
| POST | `/v1/pair` | none (code) | code hash, TTL, single use (`machines.pair`) | owner from pairing row; machine from `machineKey` (RA-2) |
| POST | `/v1/session/revoke` | C | own token only | actor |
| POST | `/v1/users/:id/setup` | A | `assertAdmin` (`auth.setupLink`) | path id, admin only |
| GET | `/v1/worker/connect` (WS) | W | `actor.kind === 'worker'` | `actor.machineId` |
| POST | `/v1/spaces/:s/github/execute` | C | chat readable, machine/folder/remote match, `github.authorize` (re-checked) | body ids validated against chat |
| POST | `/v1/github/installations` | A | `assertAdmin` | n/a |
| GET | `/v1/spaces/:s/github` | C, W | `spaceFor` | path |
| PUT | `/v1/spaces/:s/github` | C | `spaceFor`, writable, org admin, installation bound to team | path |
| POST | `/v1/spaces/:s/github/authorizations` | C | `spaceFor`, machine usable, machine grant, grant op (RA-8) | body machineId checked |
| GET/PUT | `/v1/settings/user` | C | the caller | actor |
| GET | `/v1/teams/:t/settings` | C | `assertTeam` | path checked |
| PUT | `/v1/teams/:t/settings` | C | member and org admin | path checked |
| GET | `/v1/spaces/:s/settings` | C | `spaceFor` and `assertTeam` | path checked |
| PUT | `/v1/spaces/:s/settings` | C | as GET, plus org admin and writable | path checked |
| GET | `/v1/spaces/:s/settings/resolved` | C, W | `spaceFor` (worker: grant and owner access) | actor or machine owner |
| GET | `/v1/identity` | any | authenticated | actor |
| GET | `/v1/users` | A (no teamId); C (teamId) | `assertAdmin` / `assertTeam`, filtered by shared Spaces | query checked |
| POST | `/v1/users` | A | `assertAdmin` | n/a |
| POST | `/v1/users/:u/state` | A | `assertAdmin`, last-admin guard; disconnects machines | path |
| POST | `/v1/users/:u/credentials` | A | `assertAdmin` (RA-3) | path |
| GET | `/v1/teams` | A all; C own | kind switch | actor |
| POST | `/v1/teams` | A | `assertAdmin`, first admin required | body adminUserId (admin only) |
| GET | `/v1/memberships` | A, C | `assertTeamAdmin` | query checked |
| POST | `/v1/memberships` | A, C | `assertTeamAdmin`; org admin only changes existing members; last-admin guard; Space ids in team | body checked |
| GET | `/v1/audit` | A; C with teamId | `assertAdmin` / `assertTeamAdmin`, redacted | query checked |
| POST | `/v1/pairings` | A (any owner), C (self) | `createPairing` | ownerUserId honoured for A only |
| GET | `/v1/machines` | A all; C usable | `canUse` filter | actor |
| GET | `/v1/machines/:m` | A, C | `usable` (404) | path checked |
| PATCH | `/v1/machines/:m` | A, owner | `owned`; team the owner is in; allowed users in team | path checked |
| DELETE | `/v1/machines/:m` | A, owner | `owned`; then disconnect | path checked |
| POST | `/v1/machines/:m/spaces` | A, owner | `owned`; Space within owner's access | body spaceId checked against owner |
| POST | `/v1/machines/:m/requests` | C | `usable`, op not `chat`, `allowed` (owner op, Space access, grant, archived) | body ids checked; requester = actor |
| GET | `/v1/machines/:m/requests/:r` | C | own requests only, re-check `allowed` | actor |
| GET | `/v1/spaces` | C | caller's Spaces | actor |
| POST | `/v1/spaces` | C | org admin | body teamId checked |
| GET | `/v1/spaces/:s` | C | `spaceFor` | path |
| GET/POST | `/v1/spaces/:s/folders` | C | `member` (`spaceFor`), writable for POST; Git URL validation | path |
| GET | `/v1/spaces/:s/chats` | C | `member`, visibility filter | path |
| POST | `/v1/spaces/:s/chats` | C | `member`, writable, machine usable, identities, GitHub leases, `createRequest` re-check | body machineId checked |
| GET | `/v1/spaces/:s/chats/:c` and `/items` | C | `readRow` (Space and visibility) | `(id, spaceId)` |
| POST | `/v1/spaces/:s/chats/:c/{messages,cancel,responses,edits,forks}` | C | `readRow`, writable, `createRequest` as the sender | actor |
| POST | `/v1/spaces/:s/chats/:c/commands/:x/withdraw` | C | `readRow`, own command | actor |
| GET/POST | `/v1/spaces/:s/chats/:c/tasks` | C, W | reader, or the worker the chat is pinned to | checked |
| GET | `/v1/spaces/:s/archive`, `/assignees`, `/revision`, `/tasks`, `/tasks/:t`, `/ai-members` | C, W | `actorOf` (`spaceFor`) | `(spaceId, ref)` |
| POST | `/v1/spaces/:s/ai-members` | C | `actorOf` and org admin | path |
| POST/PATCH/DELETE | `/v1/spaces/:s/labels[/:l]` | C | `requireMember` | `(id, spaceId)` |
| DELETE | `/v1/spaces/:s/tasks/:t` | C | `requireMember`, no live claim | `(spaceId, ref)` |
| POST | `/v1/spaces/:s/tasks/:t/{archive,unarchive}` | C, W | `actorOf`; a worker releases only its own chat's claim | header chat for W |
| POST/PATCH | `/v1/spaces/:s/tasks`, `/tasks/:t` | C, W | `actorOf`, writable; assignee, parent and deps scoped to Space | `(spaceId, ref)` |
| POST/PATCH/DELETE | `/v1/spaces/:s/tasks/:t/comments[/:c]` | C, W | `actorOf`; edit by author; delete by author or org admin | author from actor |
| POST | `/v1/spaces/:s/tasks/:t/claims` | W | `requireWorker`, the chat is of this Space and machine | `actor.machineId` |
| POST | `/v1/spaces/:s/claims/:k` | W | `requireWorker`, claim of this machine | `actor.machineId` |
| POST/PATCH | `/v1/spaces/:s/tasks/:t/locations[/:l]` | W | `requireWorker`, own machine's locations | `actor.machineId` |
| DELETE | `/v1/spaces/:s/tasks/:t/locations/:l` | C any; W own machine | `actorOf` | checked |
| WS message | `hello`, `ack`, `result`, `transcript`, `github.git.result` | W (socket) | current socket only; scoped by `machineId`; `ingest` requires the chat pinned to the machine and the owner's Space access (RA-2, RA-6) | `socket.data.machineId` |
