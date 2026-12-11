# Public beta hardening evidence (CLO-692)

Defensive launch-readiness work for a public, multi-user HTTPS deployment of the collaboration backend and its workers. Base `819fdaed3` on `clowdy/dev`, worktree `WDHNSJDK`. All changes below are uncommitted at the time of writing. No exploit was built or reproduced, no live or public host was contacted, the running app was not restarted, the full suite was not run, and nothing was deployed.

Already fixed before this work: D-1 (`1b03c757b`), RA-1 invitation issuer authority and RA-2 machine identity across owners (`819fdaed3`), and the shared-worker trust copy. Settled by the user: shared worker machines are dedicated, disposable team environments (containers), not isolated per user; members' runs act as the worker's OS account (WDD-01, DP-03 by design).

Each finding was re-read in code before it was changed; the review's claims were not taken as given.

## Slices

### CLO-693: Git folder authority and source types (DP-01, WDD-04, DP-08, RA-6)

- `apps/daemon/src/backend/chats.ts` `createFolder`: needs an Organization administrator (`store.assertTeamAdmin`) as well as Space membership; members now get the existing forbidden answer. Neither the desktop app nor the web pages create folders (they only list them), so no control disappears from the interface.
- New `apps/daemon/src/workspace-provisioning/gitRemote.ts` `isRemoteGitUrl`: accepts `https://host/path`, `ssh://[git@]host[:port]/path` and `git@host:path`; refuses credentials, control characters, backslashes, `file:`, `ext::`, local paths and other schemes. Used by the backend on creation and by the worker before any clone (`workspace-provisioning/index.ts` `prepare`), which also runs git with `GIT_ALLOW_PROTOCOL=https:ssh`. Local single-user clones are unchanged.
- `chats.ts` `ingest`: authorizes the worker through `spaceFor` (active machine and Space grant), so transcript entries stop when the grant is revoked.
- Tests: new `test/backend-folders.test.ts`; additions in `backend-chats.test.ts`, `backend-initial-git-worker.test.ts`; provisioning fixtures adapted in `workspace-provisioning.test.ts`.

### CLO-694: team Git branch policy and transport (WDD-02, WDD-03)

- `apps/daemon/src/backend/worker/github.ts` `workerGitResolver`: a team push needs a workspace with a recorded branch; root-mode chats, a detached HEAD and a HEAD that differs from the recorded branch are refused before any token is used.
- `apps/daemon/src/backend/githubOperations.ts` `runTeamGit`/`checkTeamPush`: learns the default branch with an authenticated `git ls-remote --symref` through the team transport (works for private repositories; never trusts local `refs/remotes/origin/HEAD`), refuses the default branch or an unknown one, and pushes the recorded branch by name. Each read and push gets its own one-shot credential helper for the same token.
- `apps/daemon/src/github/gitTransport.ts`: for team operations only, `-c` overrides clear `curloptResolve`, the cookie file and the SSH command, and the operation is refused when the repository's own config (local or worktree scope, which an agent can write) sets a proxy, CA, client certificate, `sslVerify`, name resolution or cookie file, at any URL level. The operator's global and system git config and the worker's environment (proxy and CA variables) are kept, so a worker behind a corporate proxy or CA still pushes. Personal git is unchanged.
- Push to an empty repository is refused for team pushes: without a remote `HEAD` the default branch is unknown.
- Tests: `backend-github-operations.test.ts` (private-repository feature push allowed, default refused, detached and mismatched refused, transport overrides, custom TLS refused), `backend-worker-github.test.ts` (allowed worktree push, refusal after a branch switch, root mode refused).

### CLO-695: private data and deployment defaults (WD-01, WDD-07, WDD-08, WDD-09, WDD-10)

- `apps/daemon/server/clowdy-server.sh`, `server/unit.ts`, `server/ctl.ts`: preparing data and credential directories fails instead of warning when they cannot be made private; existing credential files are repaired on install and checked at start.
- Units: `UMask=0077`, `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict` with optional (`-`-prefixed, so a root that does not exist yet does not stop the unit) `ReadWritePaths` for the data, project and workspace roots, `ProtectHome=no` (agents use the account's tools and projects), kernel protections, `RestrictSUIDSGID`, `LockPersonality`, `RestrictRealtime`. No syscall filter or capability drop, so ordinary developer tooling keeps working.
- `apps/daemon/src/backend/worker/store.ts` and `src/backend/main.ts`: worker and backend SQLite database, `-wal` and `-shm` files created and repaired to 0600.
- `upgrade` refuses without a verified checksum unless `--allow-unverified-package` is passed; a mismatch always fails. `server/README.md` now describes building the package locally instead of linking a release that does not exist.
- `apps/daemon/src/backend/network.ts`: one TLS check shared by the network listener and the server role: key file not group/world readable, certificate parses, is within its validity dates and matches the key.
- Tests: `server/{unit,clowdy-server}.test.ts` additions, new `test/backend-file-modes.test.ts`, `backend-network.test.ts` additions.

### CLO-696: credential revocation, admin bearer scope, rate limits (RA-3, RA-4, RA-5)

- `apps/daemon/src/backend/store.ts` `resetCredential`: in one transaction revokes browser sessions, desktop bearers and pending desktop authorizations of the user. Password unchanged (see decisions).
- `apps/daemon/src/backend/server.ts` `isLocalPeer`: the admin bearer is accepted only when the socket peer is loopback or one of the host's own interface addresses (IPv4-mapped forms included), on any listener; other or unknown peers get the same 401 as an unknown bearer. Host and forwarded headers play no part. The admin CLI (`src/backend/admin.ts`) connects to the `endpoint.json` URL, which on a directly exposed TLS server is the host's own name; two earlier versions (loopback bind only, then loopback peer only) would have broken it and were fixed in integration and review.
- `apps/daemon/src/backend/authHttp.ts`: shared bounded in-memory limiter on sign-in, registration and invitation accept, desktop authorization, pairing-code redemption and credential routes: 300 requests per peer per minute, 60 per account or identifier per minute, at most 10,000 buckets with eviction, 429 with `Retry-After: 60`. The existing login throttle stays.
- Re-checked denials, with tests: a member's `POST /pairings` naming another owner is ignored, a worker bearer on pairing gets 403, cross-Organization administrator actions were already covered.
- Tests: `backend-auth.test.ts`, `backend-access.test.ts`, new `backend-rate.test.ts`.

### CLO-697: worker and client resource bounds (WD-02, DP-04, RA-5 storage)

- `apps/daemon/src/backend/worker/worker.ts`: inbound messages over 1 MiB are refused before parsing, envelopes are validated before dispatch, at most 32 requests and ephemeral Git operations in flight per backend with a busy answer beyond that.
- `apps/daemon/src/backend/client.ts`: redirects refused, response bodies capped at 8 MiB while streaming, the 15-second timeout kept. `worker/pair.ts` already refused redirects and capped at 64 KiB.
- `apps/daemon/src/backend/machines.ts`: settled machine requests older than seven days are deleted at most once a minute, except those referenced by chat history; expired and spent pairing codes were already cleaned. No schema change.
- Tests: new `backend-worker-limits.test.ts`, `backend-client-limits.test.ts`, `backend-machines.test.ts` additions.

## Checks

Integrated run after all five slices, from `apps/daemon` unless noted:

| Check | Result |
| --- | --- |
| `bun run typecheck` | exit 0 |
| root: `bunx biome check` over the 33 changed TypeScript files | exit 0, no findings |
| `clowdy with-lock tests -- bun test server/{unit,ctl,package,clowdy-server,roles}.test.ts test/backend*.test.ts test/workspace-provisioning.test.ts test/github-git-transport.test.ts --timeout 20000` | exit 0, 353 pass, 1 skip (existing flock case), 0 fail, 33 files |

These are the final results, after the review fixes and the team-git change below. Before them the same set gave exit 0, 350 pass, 1 skip. Each slice also ran its own focused tests, typecheck and Biome with exit 0 and had its own reviewer.

### Independent review

A separate review thread (`cht_01M9CC0VVS6HP37Z1FCAVRYWMC`) read the whole diff and traced redelivery against the in-flight ceiling, message sizes against the 1 MiB cap and request cleanup against chat history. It found and fixed two defects:

1. The admin bearer rule accepted only `127.0.0.1`/`::1`, so the admin CLI against a public TLS backend (which reaches its own address) got 401. Fixed with `isLocalPeer`; `backend-rate.test.ts` covers own address, IPv4-mapped, loopback, remote and missing peer.
2. `ReadWritePaths` without `-` made systemd refuse to start the unit when a configured project or workspace root did not exist yet. Fixed; `unit.test.ts` updated.

It also reported that team git stripped the operator's proxy and CA variables and refused global CA settings, which would stop a worker behind a corporate proxy or CA from pushing. The coordinator changed this (see CLO-694 above) and added tests: a repository-scoped proxy is refused before git runs; an operator global CA and `HTTPS_PROXY` are kept. Focused run `bun test test/backend-github-operations.test.ts test/backend-worker-github.test.ts test/github-git-transport.test.ts`: exit 0, 44 pass. This last change was reviewed by the coordinator only.

Not run: the full suite, desktop typecheck or tests (no desktop file changed), a packaged build, a real Linux systemd host, a real GitHub App push, live OpenSSH, Windows.

## Public beta readiness criteria

Go when all of these hold:

1. These slices are committed after the independent review, and the integrated checks above pass on the committed revision.
2. The disposable packaged verification below passes on a throwaway Linux host or container.
3. The deployment uses TLS with a certificate whose names match `CLOWDY_BACKEND_ALLOWED_HOSTS`, a key file mode 0600, and either a direct TLS listener or a reverse proxy that forwards only the public routes.
4. Operators of shared worker machines run them as dedicated, disposable environments without personal credentials or production access, as the README and sharing copy say.
5. Team Git uses a GitHub App installation whose repositories protect their default branch as well (the worker refuses default-branch pushes; branch protection is the second layer).
6. Each decision below is either taken or explicitly accepted as a beta limitation.

No-go when any of these hold: a check above fails on the committed revision; the packaged service starts with any data or credential file readable by other accounts; the admin CLI does not work on the packaged server; a team push to a private repository fails on a feature branch or succeeds on the default branch; a server is exposed without TLS.

## Disposable packaged verification plan

On a throwaway Linux container or VM only (for example the repository's `apps/daemon/server/test-host`), never a live or shared host:

1. `./clowdy server build linux-x64` (or arm64); install over ssh to the throwaway host with the published checksum. Confirm `upgrade` without a checksum refuses, and with a wrong checksum fails.
2. Start the backend role with a test certificate. Confirm the data directory is 0700 and the database, `-wal`, `-shm`, credential and key files are 0600; with a deliberately readable key the service refuses to start.
3. `systemctl show` the units: `UMask=0077` and the hardening directives present; the worker can still run git, Bun and an agent in a configured project root.
4. From the host, run the admin CLI: `user-create`, `org-create`, `credential-reset`; confirm reset ends that user's browser and desktop sessions. From another machine, confirm the admin bearer is refused.
5. Pair a worker, grant a Space, create a Git folder as an administrator (https and scp forms) and confirm a member is refused. Start a shared chat, push a feature branch of a private test repository through the team transport, confirm a push from the default branch is refused.
6. Revoke the machine's Space grant and confirm further transcript entries do not appear.
7. Sign in repeatedly with a wrong password from one client until 429 appears, then confirm normal use recovers after a minute.
8. Destroy the host afterwards.

## Open product decisions

1. **Folder removal and rename.** There is no route to remove or rename a Space folder. Recommendation: administrators may remove or rename, with chat history kept.
2. **Existing folders with refused URLs.** Stored rows were not migrated; such a folder now fails on the worker when it is provisioned. Recommendation: flag it visibly to administrators rather than hide it.
3. **Default-branch pushes.** Always refused for team pushes; no Space opt-in exists. Recommendation: keep refusing for the beta.
4. **Password on credential reset.** Unchanged. Recommendation: keep; password compromise goes through account recovery.
5. **Admin and worker bearer expiry and rotation.** Not implemented; needs persistence and worker protocol work. Recommendation: rotation command after the beta, documented as a limitation now.
6. **Worker task-board authority (DP-02) and member approvals (DP-03).** A worker with a Space grant can still edit, cancel and archive unclaimed tasks; any member who can use a chat can give a one-time approval. Under the dedicated-worker model this is the documented behavior. Recommendation: for the beta, document; after it, restrict worker cancel/archive to a human and record the approving user.
7. **Reverse proxy and rate limits.** Behind a proxy or a shared NAT all clients share the peer budget of 300 requests a minute: about ten desktops signing in at once while polling every two seconds reach it. A proxy on the same host is a local peer, so a stolen admin bearer would work through it. At the 10,000-bucket cap the oldest bucket is evicted, so a flood of unique keys can reset a counter, and 60 requests a minute against one login can keep that login out for a minute. Recommendation: for the beta, serve TLS directly (no proxy) or proxy only the public routes; before a larger rollout add a trusted-proxy setting and raise the peer limit.
8. **systemd sandbox scope.** `ProtectSystem=strict` makes everything outside the configured roots read-only, including project folders elsewhere (for example under `/srv`) and paths under `/run`; operators add a drop-in, as the README says. A changed data or project root takes effect only after the unit is rewritten by `install`. Recommendation: keep strict with the documented drop-in, verify on a real host (plan step 3), and also rewrite the unit on `restart`.

## Remaining risks (accepted or deferred)

- Packages are not signed; integrity rests on the checksum over an authenticated channel (WDD-09).
- The temporary 0600 team-token file is readable by the worker's own account while an operation runs (WDD-03 path 1), accepted under the dedicated-worker model.
- Rate limits and in-flight ceilings are per process and reset on restart; there are no per-account storage quotas for chats, tasks or retained history. Chat item and task board reads have no result bound (DP-06). Worker outboxes still grow without bound (WDD-05).
- Bun assembles a WebSocket message before the worker's size check runs; the backend's own 1 MB socket limit bounds what a backend sends.
- Named Git hosts may still be internal hosts reachable from a worker; a worker is a dedicated environment and its network is the operator's to restrict.
- Low and Info items not touched here stay as listed in `security-review.md`: D-2 (bearer before backend identity over SSH; SSH mode is for single-tenant hosts), D-3, D-4, D-6, D-7, DP-05, DP-07, DP-09, WDD-11, WDD-12 and the Info items.
- systemd hardening is unit-tested by rendering only; not yet run on a real host (step 3 above).

## Unsupported for the beta (parity gaps)

- Per-member OS isolation on shared machines.
- Windows server or worker packages; Windows desktop SSH backend connections unverified.
- Package signing, bearer rotation, trusted reverse-proxy headers, per-account quotas.
