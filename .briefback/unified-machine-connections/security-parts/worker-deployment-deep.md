# Worker and deployment security review, deep pass

Revision: `f0774a8dc` on `clowdy/dev`. Part of CLO-689. Read-only review: no source changed, no host contacted, no exploit or reproduction written. This file extends `worker-deployment.md` (WD-01, WD-02 stay valid and are not repeated here).

Scope: worker operations (`apps/daemon/src/backend/worker/*`) and the code they reach (`workspace-provisioning`, `backend/githubChannel.ts`, `backend/githubOperations.ts`, `github/gitTransport.ts`), the Linux server package (`apps/daemon/server/*`, `apps/daemon/scripts/server-ssh.ts`, `test-host/*`), and the local backend TLS listener (`backend/network.ts`, `apps/desktop/src/main/backends/localBackend.ts`).

## What a backend message can make the machine do

| Message | Worker check | What it touches |
| --- | --- | --- |
| `request` `machine.ping` | backend and machine ID of the scope, op in `BACKEND_MACHINE_OPS` and advertised | nothing |
| `request` `chat.create` | as above; Space and actor taken from the backend; `personal` Git identity needs `actor.owner`, `team` needs an owner folder mapping | clones every Space Git folder without a mapping (personal identity: the owner's native Git credentials), creates a local project and chat, may start an agent run with the first message |
| `request` `chat.send` / `chat.edit` | chat must be linked on this machine | queues text and attachments into the local chat; the agent runs as the owner's OS account |
| `request` `chat.respond` | item must belong to a run of the linked chat; `allow_always` only for `actor.owner` | answers questions, approves or rejects tool requests (`allow_once` for any actor) |
| `request` `chat.fork` / `chat.cancel` | chat link on this machine | forks or cancels the local run |
| `github.git` (ephemeral, token inside) | strict key allowlist and sizes, backend and machine ID, chat link, owner folder mapping, realpath equality, repository bound to `origin` | `fetch`, `push` of the current `HEAD` branch, or a team `clone` into the managed root, with a one-time token |

The worker re-verifies only that a message belongs to its own backend membership and machine ID. Space membership, the machine grant for the Space, the actor's identity and the `owner` flag all come from the backend and are trusted as sent.

## Findings

### WDD-01 — High — LAUNCH BLOCKER for shared machines until disclosed — Using a shared machine means running code as its owner

- Location: `apps/daemon/src/backend/worker/chats.ts:89-101` (`chat.send`), `apps/daemon/src/backend/worker/chats.ts:120-164` (`chat.respond`, only `allow_always` is owner-only at line 149), `apps/daemon/src/backend/worker/ops.ts:18-25`, `apps/daemon/server/unit.ts:96` (`EnvironmentFile=` of the daemon, which the env template says holds API keys), `apps/daemon/src/backend/README.md:103`.
- Property: least privilege, isolation between the machine owner and other Space members.
- Description: a team member allowed on a team machine (or any user an owner lists in `allowedUserIds`) can create chats, send messages, attach files and approve tool requests once (`allow_once`) on that machine. The agent runs in the daemon's process tree as the owner's OS account, with the owner's home folder, SSH agent and keys, Git credentials, cloud CLIs, the agent's own subscription login and every variable of the daemon's environment file. Everything the agent prints comes back to the Space as transcript. Nothing on the worker narrows this for non-owners: no separate account, no filesystem confinement, no scrubbed environment, no stricter permission preset for routed chats. The README describes sharing as access to a machine; it does not say that this is the owner's account and secrets. With a permissive preset (or an `allow_once` that any member may give), a member can read and send out anything the owner's account can read.
- Remediation: decide and document the trust model before launch: either sharing a machine is giving a shell on the owner's account (say so in the sharing UI and README, and recommend a dedicated OS account per shared machine), or routed chats from non-owners get a restricted run (separate OS user or container, an environment without the env file's secrets, a permission preset that a non-owner cannot weaken, approvals of non-owners limited to read-only tools). At minimum, a routed chat should use a fixed preset that asks the owner, not the app default.
- Defensive test: a worker test where a non-owner actor sends `chat.respond` with `allow_once` for a write or shell tool request, asserting the policy you decide (refused, or routed to the owner); a test that the environment a routed run gets excludes variables from the daemon's env file when the actor is not the owner.
- Confidence: confirmed in code (the trust is a design property; the impact depends on the permission preset the routed chat's project gets).

### WDD-02 — Medium — Team push goes to whatever branch the agent checked out

- Location: `apps/daemon/src/backend/worker/github.ts:121-137`, `apps/daemon/src/backend/githubOperations.ts:79-88`, `apps/daemon/src/backend/github.ts:218` (the lease is `contents: write` on the whole repository).
- Property: authorization of repository writes (least privilege).
- Description: for `push`, the worker reads `git symbolic-ref --short HEAD` in the chat's place and pushes `HEAD:refs/heads/<that branch>`. `HEAD` is state the agent controls, and for a chat in `root` mode the place is the owner's own mapped checkout. The only check is a character pattern, so the push may target the default branch or any existing branch (fast-forward only, as there is no `+`). The backend does not name the branch, and the token can write anywhere in the repository. Only GitHub branch protection stands between a Space member steering the agent and a direct push to the default branch.
- Remediation: let the worker take the push branch from the chat's own workspace record (`chat.workspace.branch`, made by Clowdy with the Space's prefix) and refuse when `HEAD` differs; refuse root-mode chats for team pushes, or require the Space's branch prefix; have the backend include the expected branch in the scope and refuse the default branch unless a Space setting allows it.
- Defensive test: in `backend-worker-github.test.ts`, a chat worktree whose `HEAD` was switched to `main` (and a root-mode chat) must make `push` fail without calling `execute`.
- Confidence: confirmed in code.

### WDD-03 — Medium — The one-time team token is reachable by processes of the owner's account, including the agent

- Location: `apps/daemon/src/github/gitTransport.ts:116-155` (`configOf`), `apps/daemon/src/github/gitTransport.ts:248-272` (credential file), `apps/daemon/src/daemon.ts:483-487` (credential folder `team-github-credentials` in the daemon data folder), `apps/daemon/src/backend/worker/github.ts:24` (team clones are placed under the same credential folder, `managed/`).
- Property: confidentiality of the GitHub installation token; the design comment says it is never readable by anything but the one git command.
- Description: two paths let code running as the owner's account reach the token while an operation is in flight. (1) The token sits in `op-*/credential` (mode 0600) until git's helper claims it. The agent, which a Space member steers (WDD-01), runs as the same account and can read that folder. (2) `configOf` pins the remote URL, credential helpers, extra headers, redirects, `sslVerify` and protocols, but not other `http.*` settings that git also reads from the repository's own `.git/config`: `http.proxy`, `http.sslCAInfo`, `http.sslCAPath`, `http.curloptResolve`, `http.cookieFile`. The agent can write that config in the chat's repository. A proxy together with a CA file the agent controls would let TLS verification pass for a substitute server that receives the token. Path (2) is reasoned from git's configuration precedence and was not exercised.
- Remediation: add `-c` overrides for `http.proxy=` (and the host- and URL-level variants), `http.sslCAInfo=` set to the system bundle, `http.sslCAPath=`, `http.curloptResolve=`, `http.cookieFile=`, `http.sslCert=`/`http.sslKey=`, or run git with `GIT_CONFIG_NOSYSTEM=1` and a safe directory list and read only the remote refs needed. Also drop `HTTPS_PROXY`/`https_proxy`/`ALL_PROXY` from the transported environment unless the owner configured one. For path (1), accept and document it, or run team Git in a process the agent cannot read (separate account or a helper that passes the token over a pipe instead of a file). Move team clones out of the credential folder.
- Defensive test: in `github-git-transport.test.ts`, a repository whose `.git/config` sets `http.proxy` and `http.sslCAInfo` must either be refused or run with those values neutralized (assert the effective config of the git invocation through a recording `program`).
- Confidence: (1) confirmed in code; (2) plausible.

### WDD-04 — Medium — Any Space member can make the owner's machine clone a local path or an internal host

- Location: `apps/daemon/src/backend/chats.ts:151-170` (any Space member creates a folder; the `gitUrl` check refuses options, spaces and embedded credentials only), `apps/daemon/src/backend/worker/chats.ts:314-331` (every Space folder is provisioned on every `chat.create`), `apps/daemon/src/workspace-provisioning/index.ts:180-181` (`git clone -- <url>` with the inherited environment and the owner's Git configuration).
- Property: confidentiality of the owner's local files; SSRF from the owner's network position with the owner's credentials.
- Description: a folder URL may be a local path, `file://`, an `ssh://` or `https://` address of a host only the owner's machine can reach. When the owner creates a chat in that Space and picks `personal` for the folder (the worker requires an identity for every Git folder of the Space, so a newly added folder is part of every later creation), the worker clones it with the owner's SSH agent, credential helpers and network. The clone lands in the Space's project, where the chat's agent, and through it every Space member, can read it. The owner has to make the choice, but the URL is set by someone else, and the prompt does not say it may be a path on the owner's own disk.
- Remediation: on the worker, accept only `https://` and `ssh://`/scp-style remote URLs for provisioning (refuse local paths and `file://`), run the clone with `-c protocol.allow=never -c protocol.https.allow=always -c protocol.ssh.allow=always` (and `GIT_ALLOW_PROTOCOL=https:ssh`); on the backend, validate `gitUrl` against the same list and limit folder creation to Space admins; show the full URL when the owner chooses `personal`.
- Defensive test: a provisioning test where a Space folder URL is a local repository path or `file://` URL must be refused before git runs; a backend test that `createFolder` refuses those URLs.
- Confidence: confirmed in code (whether the owner would pick `personal` for such a folder is a user decision).

### WDD-05 — Low — Worker outboxes are unbounded and every start re-sends every routed item

- Location: `apps/daemon/src/backend/worker/store.ts:236-253`, `apps/daemon/src/backend/worker/store.ts:337-345`, `apps/daemon/src/backend/worker/chats.ts:417-424` and `482-489`.
- Property: availability (disk and bandwidth of the machine).
- Description: transcript rows and unacknowledged results stay until the backend acknowledges them, with no cap or age limit; a backend that stops acknowledging lets them grow without bound. At each start, `resync` queues every item of every run of every routed chat again.
- Remediation: cap the outbox per backend (rows and bytes) and drop or compact the oldest with a recorded gap; resync from a stored high-water mark instead of the whole history.
- Defensive test: a store test that the outbox stops growing past its cap and reports the gap.
- Confidence: confirmed in code.

### WDD-06 — Low — The machine key is one bearer identifier for every backend and is printed

- Location: `apps/daemon/src/backend/worker/main.ts:20` (printed to stdout, the journal under systemd), `apps/daemon/src/backend/worker/cli.ts:38` (`memberships` lists it), `apps/daemon/src/backend/worker/pair.ts:57` (sent to every backend), `apps/daemon/src/backend/machines.ts:196-230`.
- Property: integrity of machine identity.
- Description: the backend identifies a re-paired machine only by `machineKey`. Anyone holding the key and a pairing code of the machine's owner can pair a different process as that machine: it keeps the machine ID, shares and Space grants, and the real worker's credential is dropped. A removed machine can be claimed by any user with a code and the key (it starts over as personal). The same key goes to every backend the machine joins, so one backend's operator learns the identifier used at the others.
- Remediation: derive a per-backend key (for example an HMAC of a local secret and the backend ID), or prove possession of a key pair on re-pairing; stop printing the key in logs and CLI output.
- Defensive test: a backend test that re-pairing with a known key but no proof of possession does not inherit grants (after the remediation), and a worker test that `main.ts` output carries no key.
- Confidence: confirmed in code (the preconditions are narrow).

### WDD-07 — Low — Worker credentials can briefly or permanently sit in files with the umask's mode

- Location: `apps/daemon/src/backend/worker/store.ts:65-69`.
- Property: confidentiality of worker credentials at rest.
- Description: the store creates `backend-worker.sqlite` with the process umask and only then sets 0600; the `-wal` and `-shm` files that hold the same pages (worker tokens included, in plain text) are never set. `mkdirSync(..., { mode: 0o700 })` affects only a folder it creates. The data folder is normally private, so this matters only together with WD-01 or a data folder moved by `CLOWDY_DATA_DIR`.
- Remediation: set `umask(0o077)` around the open (or in the unit with `UMask=0077`), check the folder's mode and owner, and set 0600 on the `-wal` and `-shm` files after opening; consider an OS keychain as the README already notes.
- Defensive test: create the store with a umask of 022 in a fresh folder and assert 0600 for the database and both companion files.
- Confidence: confirmed in code.

### WDD-08 — Low — The service units carry no hardening

- Location: `apps/daemon/server/unit.ts:75-107` (daemon), `apps/daemon/server/unit.ts:120-145` (backend).
- Property: defense in depth, resource bounds for a network-facing service.
- Description: both user units lack `UMask=0077`, `NoNewPrivileges=yes`, `MemoryMax`/`TasksMax`/`LimitNOFILE`, and the backend, which runs no agents and may listen beyond loopback with TLS, also lacks `PrivateTmp`, `ProtectSystem=strict` with `ReadWritePaths=` for its data folder, `ProtectHome=read-only`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictSUIDSGID`, `LockPersonality`, and `SystemCallFilter=@system-service`. Several of these need user namespaces in a user unit; on hosts without them systemd refuses or ignores them, so they must be chosen carefully.
- Remediation: add `UMask=0077` and resource limits to both units; for the backend add the directives that work in user units on the supported distributions (test on Ubuntu 24.04 with `systemd-analyze --user security clowdy-backend.service`).
- Defensive test: extend `unit.test.ts` to assert the directives in the rendered backend unit and `UMask=0077` in both.
- Confidence: confirmed in code.

### WDD-09 — Low — Package authenticity rests on the channel; checksums are optional

- Location: `apps/daemon/server/clowdy-server.sh:1293-1309` (`verify_checksum` warns and goes on when there is no `.sha256`), `apps/daemon/server/install.sh:1-8` (a manual install verifies nothing), `apps/daemon/server/README.md:29` (says to download a package from Releases; no workflow in `.github/workflows` publishes server packages).
- Property: integrity and authenticity of installed code.
- Description: the `.sha256` beside a tarball comes through the same channel as the tarball, so it detects corruption but not substitution. `upgrade` continues without it. The ssh installer checks the checksum over an authenticated ssh session, which is sound; the manual path has no signature to check and the README points to a release that does not exist yet.
- Remediation: sign packages (minisign or Sigstore) when they are published, ship the public key in the package and the app, and make `upgrade` refuse an unsigned or unverified package unless `--insecure-skip-verify` is given; fix the README until packages are published.
- Defensive test: `clowdy-server.test.ts` case where `upgrade` without a checksum or signature exits non-zero (after the policy change).
- Confidence: confirmed in code.

### WDD-10 — Low — TLS key files are not checked for privacy; the server role does not validate its certificate

- Location: `apps/daemon/src/backend/network.ts:56-67`, `apps/daemon/src/backend/main.ts:48-63`.
- Property: confidentiality of the TLS private key; safe failure on a wrong certificate.
- Description: neither path checks the key file's owner and mode, so a key readable by the group or others is used without warning. The desktop's `network.json` path validates the certificate (key match, dates, host) only at start, so a certificate that expires while the backend runs keeps being served. The server role (`CLOWDY_BACKEND_TLS_CERT`/`_KEY`) reads the files and does not check that key and certificate match, that the certificate is current, or that it covers `CLOWDY_BACKEND_ALLOWED_HOSTS`.
- Remediation: refuse (or warn loudly about) a key file that is not owned by the account or has group/other bits; reuse `readLocalBackendNetwork`'s checks for the server role; recheck expiry periodically and log before it lapses.
- Defensive test: `network.ts` test with a key file of mode 0644 expecting refusal; a server-role test with a mismatched key expecting a start failure.
- Confidence: confirmed in code.

### WDD-11 — Info — Transcripts carry local identifiers and paths; authorship is matched by text

- Location: `apps/daemon/src/backend/worker/chats.ts:55-59` (says local IDs and paths never leave the machine), `apps/daemon/src/backend/worker/chats.ts:502-519`, `apps/daemon/src/backend/worker/store.ts:266-282`.
- Property: data minimization; integrity of who-said-what in the shared transcript.
- Description: transcript entries send the whole local item (local `runId`, item ID, tool inputs with absolute paths such as the home folder and username). The sender of a routed message is found by matching the message text: two members who send the same text, or the owner typing locally the same text a member sent, can be attributed to the wrong person.
- Remediation: correct the comment or map local IDs and paths before sending; attach a correlation ID to the local `chat.send` command and match on it instead of the text.
- Defensive test: two members sending identical text in quick succession keep their own attribution.
- Confidence: confirmed in code.

### WDD-12 — Info — Replay protection depends on the backend after seven days

- Location: `apps/daemon/src/backend/worker/store.ts:363-364`, `apps/daemon/src/backend/worker/worker.ts:142-161`.
- Property: replay resistance.
- Description: acknowledged receipts are deleted after a week; the worker does not check `expiresAt`, so the same request ID delivered after that runs again. The backend expires requests within an hour, so this needs a misbehaving backend.
- Remediation: carry `expiresAt` in the envelope and refuse expired requests on the worker.
- Defensive test: an envelope with a past `expiresAt` is rejected.
- Confidence: confirmed in code.

## Reviewed with no findings

- Request envelopes: scope must name this backend and machine; ops outside `BACKEND_MACHINE_OPS` or not registered are refused; `owner` ops need `actor.owner`; receipts make delivery idempotent and a restart fails a running request rather than running it again; a malformed message closes the socket.
- `welcome` must name the stored backend and machine IDs before anything is sent or accepted.
- Git channel: strict key allowlist, printable bounded IDs, repository pattern, token length cap, one use per ID per socket, fixed `ok`/`not ok` replies with no error text, 16 pending on the backend side.
- Team Git binding: remote addresses must all be the same GitHub.com repository; random stand-in remote; `insteadOf` pinned and exact-length rules refused; credential helpers and extra headers cleared at each level; one-time helper that claims the file; `DROPPED` environment variables; hooks off for reads, `--no-verify` for pushes; mapping re-checked by realpath before and after the token is used.
- Path confinement in `WorkspaceProvisioner`: hashed folder names under the managed root, `managedDirectory` refuses replaced folders and symlinks, `--` before URLs and paths, `check-ref-format --branch` for bases, owner-only folder mappings from the CLI (`map-folder` needs an absolute path).
- Worktree base for non-team chats is validated in `createNewWorkspace` (`hasBase`, `--end-of-options`); `teamWorktreeBase` refuses options, `..`, `@{` and special characters; the Space's `branchPrefix` passes `branchPrefixProblem`.
- Routed attachments go through `safeFileName` and are written `wx` with mode 0600.
- Pairing: TLS or loopback HTTP only, no redirects, capped answer, timeout; a pinned CA replaces the system roots for that backend.
- Server package: no root and no sudo; `install.sh` only execs the bundled script; env templates written with `umask 077`; backups 0600 in 0700 folders; env files parsed without `eval`; unit values escaped by tested code; uninstall and purge refuse `/`, the home folder and folders that do not look like Clowdy's; `flock` serializes changes; daemon and backend bind loopback by default and the backend refuses a non-loopback address without TLS.
- ssh installer (`apps/daemon/scripts/server-ssh.ts`): `BatchMode`, no agent or X11 forwarding, host key must already be known, `umask 077` upload folder, `sha256sum -c` before unpacking, upload removed afterwards.
- Local backend: `backendEnvironment` strips the server role's host and TLS variables, so only `network.json` opens a network listener; `network.json` needs `enabled: true`, an IP or `localhost` bind, an `https` origin on the same port, absolute PEM paths, a matching current certificate for that host; `parseEndpoint` accepts only a loopback URL and drops loopback or wildcard advertised URLs.
- `test-host/*`: throwaway container, ssh bound to `127.0.0.1`, keys only, password locked, no sudoers entry for `clowdy`; privileged only because systemd runs as PID 1.

## Tests run

All from `apps/daemon`, each separately, exit code recorded at once:

| File | Exit | Result |
| --- | --- | --- |
| `server/unit.test.ts` | 0 | 12 pass |
| `server/ctl.test.ts` | 0 | 13 pass |
| `server/package.test.ts` | 0 | 14 pass |
| `server/clowdy-server.test.ts` | 0 | 43 pass, 1 skip |
| `server/roles.test.ts` | 0 | 42 pass |
| `test/backend-worker-routes.test.ts` | 0 | 6 pass |
| `test/backend-worker-github.test.ts` | 0 | 6 pass |
| `test/backend-upgrade.test.ts` | 0 | 6 pass |

## Missing negative tests

- Worker `request` handling: an envelope scoped to another machine or backend, an op not advertised, an `owner` op from a non-owner, a request before `welcome`, a malformed `actor` (no test file exercises `BackendConnection.request` refusals directly).
- `chat.respond` by a non-owner with `allow_always` (refused) and with `allow_once` (whatever WDD-01 decides); an `itemId` from another chat.
- `chat.fork` with a `sourceChatId` of another Space on the same machine (the worker trusts the backend here).
- `chat.create` with a `personal` identity from a non-owner, a `team` identity without a folder mapping, an unknown identity folder, and a local-path or `file://` folder URL (WDD-04).
- Team push with `HEAD` on the default branch or in a root-mode chat (WDD-02); repository config with `http.proxy`/`http.sslCAInfo` (WDD-03).
- Worker store file modes under a permissive umask, including `-wal` and `-shm` (WDD-07).
- Inbound message size and burst limits on the worker (WD-02).
- Rendered unit hardening directives (WDD-08); `upgrade` without a checksum (WDD-09).
- TLS key file mode and server-role certificate validation (WDD-10).

## Not covered

- The backend's own authorization of chat routes, folder creation and Git leases beyond what the worker relies on (other parts of CLO-689 cover the backend).
- The daemon's permission presets and how a routed chat's project picks one; WDD-01's impact depends on it.
- Runtime behavior of git with hostile repository config (WDD-03 path 2 is reasoned, not run); BusyBox tar extraction safety; systemd directive support per distribution.
- Desktop UI that writes `network.json` (none found) and how the desktop shows Space folder URLs to the owner.
- Windows and macOS worker specifics (file modes on Windows, keychain use).
