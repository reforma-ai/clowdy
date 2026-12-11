# Security review of candidate f0774a8dc (CLO-689)

Candidate: `f0774a8dc` on `clowdy/dev` ("connect to collaboration backends through SSH"). Defensive source and configuration review only: no exploit, no reproduction, no live host contacted (max.reforma.dev included), no source edits, no app restart, no full suite, no commits. Findings are traced in code, not executed.

Per-area detail, with test suggestions and the missing-test inventories, is in `.briefback/unified-machine-connections/security-parts/`:

| Area | File |
| --- | --- |
| Desktop SSH backend connection, credential handling (`D-*`) | `desktop-ssh.md` |
| Authentication, access, network, web pages (first pass, no findings) | `backend-authn-authz.md` |
| Route-by-route authorization, machines, invitations, admin, settings, store (`RA-*`) | `route-authz-audit.md` (with the route table) |
| Chats, tasks, GitHub, worker HTTP client (`DP-*`) | `backend-dataplane.md` |
| Worker and deployment, first pass (`WD-*`) | `worker-deployment.md` |
| Worker operations, Linux server package, TLS listener (`WDD-*`) | `worker-deployment-deep.md` |

## Verdict

No Critical findings. Two High findings; both are launch blockers for the feature they belong to:

1. **D-1: SSH backend connections do not work as designed in the real app, and fail toward sending the credential to a local port in clear text.** Block the SSH feature until fixed.
2. **WDD-01: sharing a machine means running agents as the machine owner's OS account.** Not a code bypass but an undisclosed trust model. Block shared machines until it is disclosed or the routed run is restricted.

The 14 Medium findings are not individually launch blockers, but RA-1, RA-2, DP-01/WDD-04 and WDD-02 should be fixed before a multi-user deployment. Everything else can follow after launch with tracking.

This is a code review at a point in time, not a sign-off. See Limits.

## Summary table

| ID | Sev | Title | Blocker |
| --- | --- | --- | --- |
| D-1 | High | IPC parser drops `ssh`, `fingerprint`, `id`; SSH add becomes a plain loopback-http add | Yes (SSH feature) |
| WDD-01 | High | A shared machine runs members' chats as the owner's OS account, with the owner's secrets | Yes (shared machines) until disclosed or restricted |
| RA-1 | Medium | Invitations outlive the authority of the administrator who issued them | Before multi-user |
| RA-2 / WDD-06 | Medium | Machine identity inherited on a non-secret `machineKey`, across owners after removal | Before multi-user |
| DP-01 / WDD-04 / DP-08 | Medium | Any Space member can add a Git folder that blocks chat creation for others and makes the owner's machine clone a local path or internal host | Before multi-user |
| WDD-02 | Medium | Team push goes to whatever branch the agent checked out, including the default | Before team Git is advertised |
| WDD-03 | Medium | One-time team Git token reachable by the owner's own processes (the agent); repo config can steer git's TLS and proxy | Fix or document |
| DP-02 | Medium | A worker with a Space grant has full task-board write authority | Fix or document |
| DP-03 | Medium | Any member who can use a chat can `allow_once` tool approvals on the owner's computer | Tied to WDD-01 |
| D-2 | Medium | Bearer sent to the tunnel endpoint before the backend is authenticated; `backendId` is not a secret | Document |
| WD-01 | Medium | Service can start with a non-private data directory | Fix |
| WD-02 | Medium | Worker has no inbound message or concurrency limits | Fix |
| RA-3 | Low | `credential-reset` leaves browser sessions and the password in place | |
| RA-4 | Low | Admin and worker bearers never expire; admin bearer works on the network listener | |
| RA-5 | Low | No quotas or rate limits; some tables grow without bound | |
| RA-6 | Low | Transcript ingest ignores Space grant revocation | |
| DP-04 | Low | Worker HTTP client follows redirects, no response size cap | |
| DP-05 | Low | `x-clowdy-chat` / `x-clowdy-run` not verified for most worker task writes | |
| DP-06 | Low | Chat items and task board reads have no result bound | |
| DP-07 | Low | A worker can publish any HTTPS URL as a task's pull request | |
| DP-09 | Low | GitHub authorization leases unbounded per user | |
| D-3 | Low | The local forwarded port is reachable by any local process (mitigated by `ExitOnForwardFailure`) | |
| D-4 | Low | Plain-http loopback addresses accepted for any non-SSH remote connection | |
| D-6 | Low | `identityFile` only checked for control characters | |
| D-7 | Low | SSH identity quarantine is permanent until edit or removal; recovery path undocumented | |
| WDD-05 | Low | Worker outboxes unbounded; each start re-sends all routed items | |
| WDD-07 | Low | Worker database `-wal` / `-shm` files with the umask's mode | |
| WDD-08 | Low | systemd units have no hardening directives or `UMask` | |
| WDD-09 | Low | Server packages unsigned; `upgrade` goes ahead without a checksum; README points to a release that does not exist | |
| WDD-10 | Low | TLS key file mode not checked; server role does not validate its certificate | |
| RA-7/DP-10, RA-8, RA-9, RA-10, DP-11, DP-12, DP-13, WDD-11, WDD-12, D-5 | Info | See the part files | |

## Launch blockers

### D-1 (High): the IPC parser discards the SSH settings
- Location: `apps/desktop/src/main/backends/ipc.ts:12-30` (`parseRemoteInput`, not touched by f0774a8dc); sender `apps/desktop/src/renderer/features/backends/BackendDialog.tsx:150-154` and `:324-332`.
- Property: confidentiality of the member credential; fail-closed transport choice.
- Weakness: `parseRemoteInput` rebuilds the input from `name`, `url`, `token`, `ca` only. `ssh`, `fingerprint` and `id` never reach `BackendService.addRemote`. An SSH add therefore arrives as a plain connection to the remote's `http://127.0.0.1:<port>` address, which `checkBackendUrl` (`service.ts:70-90`) accepts as loopback. The host-key confirmation never runs and the member credential goes in clear text to whatever listens on that port of the user's own computer. An SSH edit becomes a non-SSH edit and drops `ssh` from the record. Every SSH test calls the service directly, so none reaches this boundary.
- Remediation: parse and validate `ssh` (reuse `checkBackendSsh`), `fingerprint` (bounded string) and `id` in `parseRemoteInput`; reject a malformed `ssh` instead of dropping it. Consider rejecting plain-http loopback addresses that are not an SSH connection (D-4).
- Test: IPC-level test that `addRemote` with `ssh`, `fingerprint`, `id` reaches the service unchanged and a malformed `ssh` is rejected.
- Confidence: confirmed in code (I read the parser, the sender, the preload pass-through and `git log` for `ipc.ts`).

### WDD-01 (High, for shared machines): using a shared machine means running code as its owner
- Location: `apps/daemon/src/backend/worker/chats.ts:89-101` (`chat.send`), `:120-164` (`chat.respond`; only `allow_always` is owner-only, `:149`), `worker/ops.ts:18-25`, `apps/daemon/server/unit.ts:96` (`EnvironmentFile=`), `apps/daemon/src/backend/README.md:103`.
- Property: least privilege; isolation between the machine owner and other Space members.
- Weakness: a team member allowed on a team machine can create chats, send messages and attachments and give a one-time approval (`allow_once`) on it. The agent runs in the daemon's process tree as the owner's OS account: the owner's home folder, SSH keys, Git credentials, cloud CLIs, the agent subscription login and the variables of the daemon's environment file. The worker re-verifies only that a message names its own backend and machine; Space membership, grant, actor and the `owner` flag come from the backend as sent. The README describes sharing as access to a machine and does not state this. With a permissive permission preset, a member can read and send out whatever the owner's account can read. The worker does not set a preset for routed chats (no preset reference in `worker/chats.ts`), so the project's default applies; I did not trace which default a routed project gets, and that decides how severe this is in practice.
- Remediation: decide and document before launch. Either sharing equals a shell on the owner's account (say so in the sharing UI and README, recommend a dedicated OS account per shared machine), or restrict routed runs from non-owners: separate OS user or container, an environment without the env file's secrets, a fixed permission preset that asks the owner, non-owner approvals limited to read-only tools.
- Test: a non-owner `chat.respond` with `allow_once` for a write or shell request follows the chosen policy; a routed run's environment excludes the env file's variables for non-owners.
- Confidence: confirmed in code; the severity depends on the default preset.

## Medium findings

### RA-1: invitations outlive the issuing administrator
`invitations.ts:52-111` (`issue`), `:144-170` (`accept`), `:171-203` (`register`); `store.ts:330-421` (`setMembership`), `:443-470` (`setUserDisabled`). Invitations, including `role: 'admin'`, record no issuer and are not revoked when the issuer is demoted, removed or disabled; they stay valid up to 7 days and are applied through a synthetic server-admin principal. A former administrator who kept a token can regain admin with their own account or a newly registered one. Fix: store `issuerUserId`, require an active administrator issuer at accept/register, revoke an administrator's pending invitations in the same transaction as demotion/removal/disabling, and consider limiting admin invitations to the server administrator. Test: demote, remove and disable the issuer, then accepting and registering must fail. Confirmed in code.

### RA-2 / WDD-06: machine identity is a non-secret label
`machines.ts:177-238` (`pair`, especially `:197-221`), `chats.ts:917-926` (`ingest`), `tasks.ts:788-797`, `:1136-1150`; key origin `worker/store.ts:91`, printed at `worker/main.ts:20` and `worker/cli.ts:38`, sent to every backend in `worker/pair.ts:57`. Pairing binds a credential to a machine row chosen only by `machineKey`, the same UUID the worker shares with every backend and prints. (1) After a machine is removed, a later pairing of any user with that key reuses the old row and its `id`, changing the owner; chat history and task locations stay keyed to that id, and `ingest` accepts items and truncations for those chats from the new owner's worker in any Space the new owner reaches, private chats included. (2) A leaked pairing code plus the key of an active machine takes over that machine's sharing and Space grants. (3) The "paired with another user" conflict message is an oracle for key use. Fix: per-backend key pair or secret never printed, re-binding requires proof of possession; never reuse a machine `id` across owners; require an active grant and a pairing epoch in `ingest`; answer key conflicts like a bad code. Test: remove Alice's machine, pair Bob with the same key, expect a new id and no effect on Alice's chats. Confirmed in code (I re-read `machines.ts:190-235`).

### DP-01 / WDD-04 / DP-08: Git folders
`chats.ts:177-205` (`createFolder`; Space membership only, no removal route), `chats.ts:372-393` (`initialIdentities`), `worker/chats.ts:314-331`, `workspace-provisioning/index.ts:180-181`. Any Space member can add a folder whose Git URL is a non-GitHub remote or ungranted repository; non-owner members then cannot create chats in the Space and nobody can remove the folder. The URL check allows `file://`, local paths and any host, so an owner who picks the `personal` identity has their machine clone it with their own SSH agent, credential helpers and network, into the project the Space can read. Fix: restrict folder creation and add removal to administrators; backend and worker accept only `https://` and `ssh://`/scp remotes to named hosts, run clones with `GIT_ALLOW_PROTOCOL=https:ssh` and `protocol.allow=never`, and show the full URL when the owner chooses `personal`. Test: `createFolder` with `file:///etc`, a local path and `ext::sh` returns 400; non-admin creation refused. Backend confirmed; the worker's personal-identity clone path confirmed by the deep pass.

### WDD-02: team push to the checked-out branch
`worker/github.ts:121-137`, `githubOperations.ts:79-88`, `github.ts:218`. The worker pushes `HEAD:refs/heads/<current branch>`, `HEAD` is agent-controlled, the lease token can write the whole repository, so only GitHub branch protection prevents pushes to the default branch. Fix: take the branch from the chat's workspace record, refuse mismatches and root-mode chats, have the backend name the expected branch and refuse the default branch unless a Space setting allows it. Confirmed in code.

### WDD-03: team token reachable by the owner's processes
`github/gitTransport.ts:116-155`, `:248-272`, `daemon.ts:483-487`, `worker/github.ts:24`. The one-time token sits in a 0600 credential file readable by the same OS account (the agent) while an operation runs; git's repository-level `http.proxy`, `http.sslCAInfo`, `http.sslCAPath`, `http.curloptResolve`, `http.cookieFile` are not overridden, so an agent can steer TLS trust for the call (this second path is reasoned from git's config precedence, not run). Fix: add the `-c` overrides or `GIT_CONFIG_NOSYSTEM`, drop proxy variables from the transported environment, move team clones out of the credential folder; accept and document path 1 or use a separate account/pipe. Path 1 confirmed; path 2 plausible.

### DP-02: worker task-board authority
`tasks.ts:73-88`, `:469-523`, `:788-849`, `:760-776`. A worker with a Space grant can create, edit, re-status, comment on, cancel and archive any unclaimed task in the Space and read the whole board; a prompt-injected agent can rewrite what other agents later act on. Fix: scope worker writes to claimed/linked tasks plus creation and comments; require a human for cancel/archive; mark agent edits in the audit trail. Test: a worker without a claim gets 403 on status, assignee, and cancel. Confirmed in code (design choice).

### DP-03: any member can approve tool requests
`chats.ts:725-785` (`respond`). Only `allow_always` is owner-restricted; `allow_once` of a shell or write approval can be given by any member who can read and use the chat. Fix: approvals default to chat creator and machine owner with a per-machine or per-Space policy for others; record the deciding user. Confirmed in code; the same design as WDD-01.

### D-2: bearer before backend authentication over SSH
`service.ts` (`#target`, `#addRemote` identity call), `ssh.ts:112`. The member bearer is sent to whatever listens on the remote loopback port before `backendId` is compared; `backendId` comes from an unauthenticated route and is not a proof, so another local account on the remote host that takes the port can replay it. The mismatch quarantine triggers only after the bearer has been sent. Fix: document SSH mode as single-tenant-host only; stronger: a backend-signed challenge against a key pinned at enrollment, or a Unix-domain-socket forward with `0600`; verify identity unauthenticated before sending the bearer (reduces the exposure). Plausible, design level.

### WD-01 / WD-02
`WD-01`: `clowdy-server.sh:596`, `:733`, `unit.ts:76`: directory preparation warns and continues if chmod fails, so a service can start on a directory that stays accessible to other local users; fail startup if privacy cannot be established. `WD-02`: `worker/worker.ts:85`, `:142`, `:162`: no message size or concurrency ceiling on the worker; a compromised paired backend can exhaust the machine. Add size caps, envelope validation and bounded queues. Both confirmed in code.

## Low and Info findings

One line each; locations, remediation and tests are in the part files.

- RA-3: `credential-reset` (`store.ts:471-485`) leaves browser sessions, pending desktop authorizations and the password; use the same revocation as `revokeAll`.
- RA-4: admin and worker bearers never expire, cannot rotate; the admin bearer is accepted on the network listener (`store.ts:216-247`, `server.ts:833-883`). Restrict `admin` to loopback, add rotation.
- RA-5: no rate limits or quotas; `machine_requests` and pairings never cleaned (`machines.ts:162-174`, `:422-480`).
- RA-6: ingest ignores grant revocation (`chats.ts:917-926`).
- DP-04: worker client does not set `redirect: 'error'` and reads unbounded bodies (`client.ts:77-90`).
- DP-05: chat/run headers not verified for most worker task writes (`tasks.ts:73-88`, `:714-740`).
- DP-06: unbounded reads (`chats.ts:218-239`, `tasks.ts:222-246`) and global `reconcile` on reads.
- DP-07: arbitrary HTTPS task PR URL (`tasks.ts:1180-1189`).
- DP-09: unbounded GitHub leases and no rate limit on execute (`github.ts:152-175`).
- D-3, D-4, D-6, D-7: desktop items listed in `desktop-ssh.md`.
- WDD-05 outbox growth; WDD-07 wal/shm modes (`worker/store.ts:65-69`); WDD-08 unit hardening and `UMask=0077` (`unit.ts:75-145`); WDD-09 unsigned packages and optional checksum (`clowdy-server.sh:1293-1309`); WDD-10 TLS key mode and server-role certificate validation (`network.ts:56-67`, `main.ts:48-63`).
- Info: Space-existence oracle (RA-7, DP-10), raw lease secret returned (RA-8), loopback Host names on network listeners (RA-9), 500 on a malformed escape (RA-10), private-chat paths visible via task locations (DP-11), transcript trust and counts (DP-12), task folder references (DP-13), local identifiers and text-matched authorship (WDD-11), replay after seven days (WDD-12).

## What is sound (verified in code by the reviews)

- Authentication: password hashing, session and credential lifecycle, browser Origin/CSRF, desktop authorization; bearers 256-bit and stored as SHA-256; pairing codes 128-bit, hashed, single-use, 10 minutes; the same answer for unknown, spent and expired codes; every Origin header refused on the API and worker socket; body limit 256 KB; WebSocket 1 MB; unknown `/v1` paths answer 401.
- Authorization: all chat, task, machine and GitHub routes go through `spaceFor`, `member` or `owned`; foreign objects read as not found; last-administrator protections; `createPairing` owner override is server-admin only; settings hold no secrets; SQL is parameterized.
- GitHub: single-repository one-shot tokens, revoked after use, fixed API origin with no redirects, leases bound to the worker machine and re-checked.
- Network: loopback default, network listener opt-in with TLS identity validation, server role requires TLS off loopback.
- Desktop SSH: app-owned known_hosts with `StrictHostKeyChecking=yes`, `BatchMode`, no agent/X11 forwarding, config forwards refused, `ExitOnForwardFailure=yes`, `--` before the host, validated host/user/port, fingerprint confirmed against a fresh rescan, ProxyJump-only first contact refused before any credential is sent; credentials encrypted by `safeStorage`, 0600/0700 modes, durable pending marker; no redirect following in the desktop client; request path allow-list.
- Deployment: no root or sudo, env templates written with `umask 077`, loopback bind default, ssh installer verifies the checksum over an authenticated session, test-host is a throwaway container.

## Existing test coverage, and checks run

All run from `apps/daemon` with `bun test <file> --timeout 20000`, or desktop vitest as noted. Exit 0 and no failures unless stated.

| Check | Result |
| --- | --- |
| desktop `src/main/backends`, `remote/ssh.test.ts`, `remote/trust.test.ts` (vitest) | 9 files, 196 passed (summary; exit code not captured separately) |
| backend-auth / access / network | 11 / 7 / 13 passed, exit 0 |
| backend-machines / invitations / settings / browser-admin / worker-routes / backend | 10 / 5 / 8 / 4 / 6 / 5 passed, exit 0 |
| backend-chats / tasks / github / github-channel / github-issuer / github-operations / github-onboarding / space-archive | 7 / 13 / 6 / 5 / 12 / 7 / 2 / 1 passed; exit codes inferred from "0 fail" summaries |
| server: unit / ctl / package / clowdy-server / roles; backend-worker-github, backend-upgrade | 12 / 13 / 14 / 43 (+1 skip) / 42; 6 / 6 passed, exit 0 |

No static analysis tool (lint or type) was run for this review.

Missing negative security tests, highest value first (details in each part file): IPC boundary carries `ssh`/`fingerprint`/`id` (D-1); worker `request` refusals (wrong backend/machine, unadvertised op, owner op from a non-owner, request before `welcome`, expired envelope); `chat.respond` policy for non-owners; machine re-pair with a known key and no proof; invitation revocation on issuer demotion; non-admin folder creation and hostile Git URL schemes; worker task writes outside a claim; team push with `HEAD` on the default branch and hostile repository git config; file modes of the worker store and TLS key; rendered unit hardening; `upgrade` without a checksum; rate limits, result-size bounds and oversized bodies; member `POST /pairings` with another user's `ownerUserId`; cross-Organization administrator actions; worker token on client routes; client redirect handling.

## Limits of this review

- Read-only reasoning from code. Nothing was exercised against a live OpenSSH server, a packaged or running Electron app, Windows, macOS keychain or Linux without a keyring, a real systemd host, a real GitHub App or two live accounts.
- The first backend authn/authz pass was shallow (auth, access, network, web only); the route-by-route audit and the data-plane review then covered the rest, but chat and task logic beyond authorization, schema migrations and the SQLite file's own permissions were not examined in depth. Renderer XSS/CSP and the `assertTrusted` implementation were not reviewed. The daemon's local (non-backend) HTTP/WebSocket surface and the permission preset a routed chat receives were not reviewed.
- The review threads used a mix of models (two of the first-pass threads on a Codex model, two deeper threads on Claude Opus high, one on Sonnet); I checked D-1 myself and spot-read RA-2 and WDD-01, and took the others as reported with code locations that should be re-read when fixed.
- Severity depends on deployment: the Medium items assume the multi-user, shared-machine usage the product aims at; a single-user local setup is far less exposed.
