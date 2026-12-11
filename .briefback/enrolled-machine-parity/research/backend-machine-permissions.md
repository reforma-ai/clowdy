# Backend worker connection and machine permissions

## Summary

A machine is a worker paired to one backend. It dials out over a WebSocket, so it needs no open port. A user can use a machine only through the backend's own checks, which run for every request and again before every delivery. Today a machine grants three things: its owner has everything; a team member of a non-restricted team share may send `machine.ping` and Space-scoped chat operations for Spaces the machine is granted to; a restricted share limits that to a list of users. There is no grant for the machine's workspace, and no push of revocation to a live session.

## How it works

**Pairing and identity** (`backend/README.md`, Machines; `worker/pair.ts`, `worker/store.ts`): a member creates a 10-minute single-use code; the worker redeems it with its `machineKey`, name, platform and arch. The machine belongs to the code's maker. Each worker holds one membership per backend (machine ID, worker credential, pinned CA) in `backend-worker.sqlite` (0600).

**Who may use a machine** (`machines.ts` `canUse`, ~line 116):

1. The owner must be an active account (`isActiveUser`); a disabled owner's machine serves nobody.
2. The owner always passes.
3. Otherwise the user must be a member of the machine's team (`isMember`, which excludes disabled accounts).
4. If the machine is `restricted`, the user must be in `machine_users`.

Anyone who fails gets `not_found`, the same answer as an unknown ID (`view` and `list` filter them out).

**Operation rules** (`machines.ts` `allowed`, ~line 433): `not_found` if `canUse` fails; `forbidden` for an owner-only operation unless the actor is the owner; for a Space-scoped request, the Space must be reachable by the requester, the machine must have a `machine_grants` row for it, and the owner must still reach the Space; archived Spaces refuse everything except cancel.

**Operations** (`BACKEND_MACHINE_OPS`, `packages/protocol/src/backend.ts` ~line 161): `machine.ping` (user), `chat.create`, `chat.send`, `chat.cancel`, `chat.edit`, `chat.fork`, `chat.respond` (all `chat`, built only by the chat routes). The protocol lists no operation for files, terminals, Git, servers, providers or the daemon's HTTP routes. `worker/ops.ts` refuses an op it does not register and an owner op for a non-owner, whatever the backend sent.

**Connection** (`backend/server.ts`, `worker/worker.ts` `BackendConnection`): the worker sends `hello` with capabilities (`ops`); the backend answers `welcome` with IDs; `online` is true while the socket is open; a newer socket for the same machine replaces the old one (close 4000); removal closes with 4001 and an invalid message with 4002. The worker reconnects with a backoff of 0.5 s doubling to 30 s.

**Requests are durable** (`machine_requests`): `pending` → `delivered` → `accepted` → `completed` or `failed`, with receipts so a redelivered request never runs twice. Requests are kept for 7 days after they end (`MACHINE_REQUEST_RETENTION_MS`). This is correct for work that must survive a disconnect. It is wrong for a live terminal or a streamed response, which needs a live channel.

**Revocation today:**

- Membership removal or a changed share: `canUse` and `allowed` are checked before each delivery, so pending requests fail and no new one is delivered. No open connection is closed, and no event tells a client that its access ended. Clients learn it on their next call (the shared chat view polls every 3 s; `stage4-evidence.md` gap 7).
- Unpair (`revoke`, ~line 333): drops the worker credential, sets `revokedAt`, clears `teamId`, `restricted`, `machine_users` and `machine_grants`, releases claims, and the connection closes with 4001.
- Owner disabled: `canUse` is false for everyone; no socket is closed by that path (checked in `canUse` on each request).

## Constraints

- **Silent re-widening (verified in code):** `update` (~lines 290–332) changes `teamId` and `restricted` but does not touch `machine_grants`. So a machine unshared from a team keeps its Space grants, and sharing it again to a team reactivates them. A new full-trust grant must not inherit this behavior.
- **Team share is already broad for `ping`:** any non-restricted team member can use `machine.ping`, which exposes the machine's online state and the acting user's ID. Not a workspace risk, but a new relay must not reuse this predicate.
- **No per-user identity inside the worker's execution:** the envelope carries `actor: { userId, owner }` (`BackendRequestEnvelope`, `backend.ts` ~line 206). The worker enforces owner-only operations from that flag. Anything that reaches the daemon's own token has no user identity at all.
- **Security review findings that apply to shared machines** (`.briefback/unified-machine-connections/security-review.md`, `security-parts/worker-deployment-deep.md`):
  - WDD-01 (High, for shared machines): a member's chat runs as the owner's OS account and sees its secrets (home folder, SSH keys, Git credentials, cloud CLIs, provider logins, the env file). The review recommends either disclosing that sharing equals a shell on the owner's account, or restricting routed runs for non-owners.
  - DP-03: any member who can use a chat can approve `allow_once` shell or write requests; only `allow_always` is owner-only.
  - WDD-02 and WDD-03: a routed push goes to the checked-out branch, and the team token is readable by the OS account's processes during an operation.
- The backend's own README says the same thing: "Agents on a shared machine act under the worker's OS account... Share only dedicated or disposable team environments."
- Member credentials and worker credentials stay worker-local in plain text under 0600 (no OS keychain on the worker side yet).

## What a new full-trust grant must do

- Be a separate table and a separate route, default empty. Scoped team shares and Space grants must keep their meaning and must not gain workspace access as a side effect.
- Be set only by the machine owner, after a confirmation that names the consequences (see the trust page). Record who confirmed, when and which confirmation text version.
- Be checked by the backend on every relay open, and by the worker on every relay open, from the actor flag the backend sends. The worker must refuse a relay session that does not carry an explicit full-trust flag, even if the backend sends one.
- Be removed by every path that ends access: removing the member from the team, unsharing the machine, disabling the account, unpairing the machine, and an owner's own revocation. Removing a grant also closes its live sessions (new code; see below).
- Clear or quarantine Space grants when a machine is unshared, or at least stop reactivating them silently. This is a fix to existing behavior, and the user should decide it.

## Constraints on the live channel (new)

- The backend has no in-memory registry of live client sessions and no push to clients. A relay therefore needs one: a registry keyed by machine and user, that `revoke`, `update`, membership removal, account disable and grant removal can each call to close sessions at once.
- A periodic re-check (for example every 15–30 s) is a second line for any path the registry misses.

## Sources

- `apps/daemon/src/backend/README.md` (Machines, Chats, Shared worker trust), `HEAD` `d7f3079a5`.
- `apps/daemon/src/backend/machines.ts`, `machineSchema.ts`, `access.ts`, `worker/ops.ts`, `worker/worker.ts`.
- `.briefback/unified-machine-connections/security-review.md` (untracked in this worktree; findings WDD-01, WDD-02, WDD-03, DP-03).

## Open questions

- Should unsharing a machine delete its Space grants (recommended), or keep them and require re-granting?
- Should a team-wide full-trust option exist, or only per-member?

## Assumptions and limits

- Read from source, not run. The 7-day retention, backoff values and close codes are from the code as read; no test was executed.
- Not verified: whether `update` closes any socket when the team changes (the read suggests no).
