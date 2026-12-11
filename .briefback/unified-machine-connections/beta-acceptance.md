# Public beta acceptance of 45057bdfc (CLO-692, CLO-689)

Candidate: `45057bdfc17987727aa8e44d994688abf6107f32` on `clowdy/dev` (worktree `WDHNSJDK`), tree clean apart from untracked `.briefback` files. Independent defensive verification: source read, existing focused suites, and a real packaged Linux service on a disposable local container.

Not done, by instruction: no exploit or reproduction was built, no real or public host was contacted (max.reforma.dev included; the only network peers were the disposable container and the local Docker bridge), no source was edited, no commit, no running app restart, no full suite, no production deployment or DNS. The earlier evidence (`beta-hardening-evidence.md`), the plan and the security review were not edited.

## Release verdict

**GO for the public beta as a direct-HTTPS backend with dedicated worker machines, with the conditions below.** I found no Critical or High defect and no regression of a fixed property. The No-go triggers in the evidence file did not fire: the packaged service never ran with a group- or world-readable data or credential file, and the admin CLI worked on the packaged TLS server. (The refusal of a network address without TLS is documented and read in `server.ts`; I did not run it.)

Conditions to keep the Go (operations and documentation, not code):

1. Serve TLS directly from the backend, certificate names equal to `CLOWDY_BACKEND_ALLOWED_HOSTS`, key mode 0600. A reverse proxy on the same host makes every client a local peer, so the admin bearer would then be accepted through it (accepted limitation 7 in the evidence).
2. Configure TLS before pairing workers (see AC-3).
3. Team Git needs GitHub branch protection on default and release branches as the second layer (AC-5).
4. Shared workers are dedicated, disposable environments, as settled by the user.
5. Say in the beta notes that sign-in has a per-login budget that one noisy client can exhaust for a minute (AC-1), and that bearers do not rotate (evidence decision 5).

## Findings, most severe first

No Critical, High or Medium. Settled user decisions were not reopened: dedicated shared machines without per-member OS sandbox, default-branch refusal, password unchanged on credential reset, direct HTTPS, no arbitrary remote relay. All are consistent with the code and the running service.

| ID | Sev | Finding | Suggested handling |
| --- | --- | --- | --- |
| AC-1 | Low | The shared per-login budget (60 requests a minute, `authHttp.ts:105-118`) counts every request, not failed sign-ins. A client that sends more than 60 sign-in requests a minute for a known login name keeps that login from signing in for the rest of each window; observed on the live service: 60 answers 400, then 429 with `Retry-After: 60`. The peer budget (300 a minute) is shared by all clients behind one NAT or proxy. Both are known (evidence decision 7) and availability only. | Beta: document. After: count failures only for the login bucket, add a trusted-proxy setting, raise the peer limit. |
| AC-2 | Low | The direct TLS listener sends no `Strict-Transport-Security`. The web pages carry a strong CSP, `nosniff`, no-referrer, COOP and CORP; JSON API answers carry no `nosniff`. For a public HTTPS name, HSTS protects against first-visit downgrade. | Add HSTS (and `nosniff`) when the listener is TLS. |
| AC-3 | Low | Switching a running backend from loopback http to the TLS listener leaves paired workers on their old URL: `machine memberships` still showed `http://127.0.0.1:<port>` until the same owner paired again with a fresh code over https (that kept the machine id and renamed it). I did not measure how long the old worker stayed offline. | Operator doc: set TLS first, then pair; or add a re-point command. |
| AC-4 | Low | `apps/daemon/server/README.md:59` says backend schemas 9 through 12 upgrade to schema 13; the code is schema 14 (`SCHEMA_VERSION = 14`, the pre-upgrade backup says schema 14) and the migration table stops at 12 → 13. | Update the README. |
| AC-5 | Low | The team push refuses only the repository's default branch (read with `ls-remote --symref` through the team transport) and any branch other than the chat workspace's recorded one. Other protected branches (release, develop) and a default branch changed between the read and the push depend on GitHub branch protection. Reading the code, the refspec is `refs/heads/<b>:refs/heads/<b>`, an empty repository is refused, the repository's own proxy, TLS and resolve settings are refused, and the operator's are kept. | Keep criterion 5 of the evidence; consider a Space setting for protected branch names. |
| AC-6 | Info | `clowdy-server machine memberships` prints the machine key; a re-pair still needs a valid, unspent pairing code, a different owner of an active key gets a conflict (a small oracle that needs a valid code) and a removed machine moves to a new row. RA-2 is fixed as claimed. | Do not paste the output into tickets. |
| AC-7 | Info | `clowdy-server backend admin` without arguments prints the usage as an uncaught error with a stack trace. Cosmetic. | Print usage and exit 2. |
| AC-8 | Info | The systemd unit is rated `7.8 EXPOSED` by `systemd-analyze security` (no syscall filter or capability drop, by design for developer tooling). `ProtectHome=no` and a read-write `/home/<user>` for the daemon, as documented. | None for the beta. |
| AC-9 | Info | Local surface, no defect found (see below): `style-src 'unsafe-inline'` in the renderer CSP, `connect-src` allows any `127.0.0.1` port, `CLOWDY_TOKEN` accepts any string, and the daemon token goes to the app's own page by design. Each is defence in depth only. | None. |

The earlier review's remaining Low and Info items (D-2, D-3, D-4, D-6, D-7, DP-05, DP-07, DP-09, WDD-11, WDD-12, unbounded outboxes and no per-account quotas) are unchanged and accepted in the evidence.

## Verified properties (code plus observation)

| Property | How | Result |
| --- | --- | --- |
| Admin bearer works only from this host's own address | Real TLS service: same token from the container's own address and from another peer (the Docker host) | 200 from own address, 401 from another peer, the same 401 as for a garbage bearer |
| Admin CLI works against a packaged TLS backend | `backend admin users`, `credential-reset`, `member-set`, `org-create` over `https://<own address>` | Works |
| Credential reset revokes sessions, keeps password | Set up a user, signed in, `credential-reset`, called `/auth/session`; signed in again with the same password | 200, then 401 after reset, sign-in still works |
| Rate limit | 80 wrong sign-ins for one login | 60 × 400, 20 × 429, `Retry-After: 60` |
| Host guard on the TLS listener | Spoofed `Host` over TLS | 403; plain http to the TLS port is not served |
| Git folders are administrator-only and source-restricted | Live: Organization administrator creates https and scp folders; `file:///etc`, a local path, `ext::sh` and `https://user:pw@…` | 200, 200, then 400 ×4; a member gets 403; the member can list (200) and cannot call `/v1/users` (403) |
| One-time pairing code | Reuse of a spent code | "The pairing code is not valid" |
| Worker setup | Paired the container's daemon as a worker over loopback, then re-paired over https with `--ca` | Online both times; machine id kept for the same owner |
| TLS identity | Key mode 0644 | Service refuses to start (`Backend TLS key file must be private (0600)`), systemd gives up after its start limit; with mode 0600 it listens only on the configured address |
| Default-branch and transport policy for team Git | Source read (`githubOperations.ts`, `gitTransport.ts`, `worker/github.ts`) and the existing suites | As described in the evidence; not run against GitHub |
| Worker limits | Source read (`worker.ts`): 1 MiB before parsing, envelope check, 32 in flight; the server-to-worker message union (`welcome`, `request`, `result-ack`, `transcript-ack`, `github.git`) is fully accepted by the validator | No regression of the live worker connection |
| Credential isolation in the running service | Admin and client tokens searched in the journal and in other processes' arguments; backend process environment; `/proc/<pid>/environ` mode | None found; only the TLS key path in the environment; 0400 |

## Packaged Linux acceptance (real service, not tests)

Environment: Docker (OrbStack) on an arm64 Mac, image `clowdy-test-host:latest` (Ubuntu 24.04, systemd 255 as PID 1, sshd, git 2.43), a fresh container `clo692-accept` with its SSH port on `127.0.0.1:2292` and its own key, known_hosts and a pinned host key (`StrictHostKeyChecking=yes`). Other containers of the machine were not touched. The container was destroyed at the end, its keys, logs and tokens deleted, and the packages I built removed from `apps/daemon/dist/server`.

| Step | Command or action | Result |
| --- | --- | --- |
| Build x64 | `./clowdy server build linux-x64` | exit 0 |
| Build arm64 (the container's architecture) | `./clowdy server build linux-arm64` | exit 0 |
| Install over ssh | `./clowdy server install clowdy@127.0.0.1 --port 2292 --identity … --ssh-option UserKnownHostsFile=… --tarball … --version …` | exit 0; daemon healthy |
| Add backend role | `clowdy-server roles set daemon,backend` | exit 0; both healthy |
| File modes | `stat`/`find` on data and config | Data folders 0700, `~/.config/clowdy` 0700; `backend.sqlite`, `-wal`, `-shm`, `daemon.lock`, `endpoint.json`, `local-credentials.json`, the worker database and its sidecars, `clowdy.db`, `daemon.json`, both `.env` files all 0600; no group- or world-accessible file outside the copied system skills (non-secret, inside a 0700 folder) and the 0755 helper in the 0700 folder |
| systemd directives | `systemctl --user show` on both units | `UMask=0077`, `NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectSystem=strict`, `ProtectHome=no`, `ProtectKernelTunables/Modules/ControlGroups=yes`, `RestrictSUIDSGID=yes`, `LockPersonality=yes`, `RestrictRealtime=yes`, `ReadWritePaths` with `-` prefixes (backend: its data folder; daemon: home and its data folder) |
| Sandbox works for developer tooling | `systemd-run --user` with the unit's own properties, then git init and commit under `~/Clowdy/projects`; write to `/usr` and `/opt` | Git ok; `/usr` and `/opt` read-only; journals show no `EROFS`/`EACCES` since start |
| Admin and pairing | `user-create` ×2, `org-create`, `member-set`, `pairing-create`, `machine pair`, `machines` | all exit 0; worker online |
| TLS with a throwaway certificate | `CLOWDY_BACKEND_HOST`, `_TLS_CERT`, `_TLS_KEY`, `_ALLOWED_HOSTS`, `_CA` | See the table above |
| Upgrade checks | `upgrade` without checksum; with a wrong `--sha256` | exit 1 both: "checksum required…", "checksum mismatch…" |
| Upgrade | `upgrade` to a second build (`398-accept.2`) with the right checksum | exit 0; pre-upgrade backups 0600 (backend schema 14); both services healthy; modes and unit directives unchanged; TLS config kept |
| Reboot | `docker restart` of the whole container | systemd up; both services back by themselves (linger); worker online; modes unchanged |
| Rollback | `clowdy-server rollback` | exit 0; both healthy on the previous release |

Not exercised in the container (gaps): a shared chat with a real agent, a team Git push (no GitHub App, no network by instruction), revoking a Space grant while a chat streams (covered by unit tests only), a second real machine for the cross-peer test (the Docker host served as the other peer), a Linux without a user systemd manager, Windows, and a real public certificate.

## Local daemon HTTP/WebSocket, renderer CSP and trusted IPC (previously unreviewed)

A review thread I started on this scope stopped early with a partial note; I discarded it and did the review myself, by reading the code and running the existing tests. No defect found; the claims are traced, not exploited.

- Daemon listener: `Bun.serve` on `127.0.0.1` only (`src/http/server.ts:214`); a Host that is not a loopback name is refused (`guard.ts`, covered by `test/http.test.ts` with rebinding-style names) and any `Origin` other than `app://clowdy` or an exact `CLOWDY_CORS_ORIGINS` entry is refused, before the WebSocket and route code. Every non-open route needs the bearer, compared by SHA-256 digests with `timingSafeEqual`; terminal, file-watch and browser-control sockets carry the bearer as a subprotocol, and browser control also refuses any browser origin. Body limits: 8 MiB JSON, per-route caps for uploads, chunked bodies cut at the limit (`body.ts`). `daemon.json` is 0600, the token is 32 random bytes by default.
- File routes resolve every component with `lstat`, follow links only to targets inside the folder and refuse links that leave it or lead nowhere (`fs/paths.ts` `locate`, `followLink`); covered by `fs-paths`, `fs-service`, `fs-http`, `fs-watch-socket` tests.
- Window: `contextIsolation`, `sandbox`, `nodeIntegration` off (also in frames and workers), `webviewTag` off, `webSecurity` on, `will-navigate` limited to the app origin with http(s) opened outside, throttled; `window.open` denied; `will-attach-webview` prevented; every permission refused except sanitized clipboard writes from the main frame; a packaged app refuses command-line switches.
- CSP (`protocol.ts`, sent with every `app://clowdy` response): `default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, images only from self, data and blob (no remote image exfiltration), `connect-src` self plus loopback. Path resolution rejects anything outside the renderer root and an installed bundle serves only files matching its signed manifest hashes.
- IPC: every `ipcMain.handle` and `on` in `ipc.ts`, `backends/ipc.ts` and `askOverlay.ts` rejects a sender that is not the main frame at the app origin; payloads are type-checked and bounded; D-1 is fixed (`parseRemoteInput` validates `ssh`, `fingerprint`, `id` and allows an SSH connection only on `http://127.0.0.1`). The bridge hands the page ids, never an address or credential after the one it adds.
- Renderer content: no `dangerouslySetInnerHTML`; one `innerHTML` assignment of a constant SVG; agent Markdown is rendered by Streamdown with raw HTML then sanitize and harden plugins, links only `https:`; text typed by people gets no raw HTML; Mermaid runs with `securityLevel: 'strict'`.
- Not reviewed: preview servers and attachment routes beyond their size caps, the browser panel's own webContents, ACP tool bridges, the OTA bundle verification and signing, macOS keychain use.

## Checks run

All on the committed revision, `git status` clean apart from untracked `.briefback`.

| Check | Result |
| --- | --- |
| `apps/daemon`: `bun run typecheck` | exit 0 |
| `apps/daemon`: `clowdy with-lock tests -- bun test server/{unit,ctl,package,clowdy-server,roles}.test.ts test/backend*.test.ts test/workspace-provisioning.test.ts test/github-git-transport.test.ts --timeout 20000` | exit 0; 353 pass, 1 skip, 0 fail, 33 files (same numbers as the evidence) |
| `bunx biome check` over the 33 TypeScript files of the commit | exit 0 (the first attempt exit 1 was my own mistake: file list passed as one argument; rerun with `xargs`) |
| `apps/daemon`: `bun test` of `http`, `fs-http`, `fs-paths`, `fs-service`, `fs-watch-socket` | exit 0; 122 pass, 0 fail |
| `apps/desktop`: vitest of `security`, `ipc`, `protocol`, `backends/*`, `Markdown` | exit 0; 228 pass in 11 files |
| Packaged build x64 and arm64, install, lifecycle, upgrade, reboot, rollback | exit 0 each; details above |
| Upgrade without checksum and with wrong checksum | exit 1 each, as required |
| Readable TLS key | service refuses to start (restart reported exit 1) |

Not run: the full monorepo suite, desktop typecheck, Windows anything, a real GitHub App, live OpenSSH tunnel from the desktop app.

## Missing tests worth adding (none blocks the beta)

- A test that the admin bearer is refused when the socket peer is not local on a real TLS listener (today only `isLocalPeer` as a unit and the loopback server).
- Login rate budget counted on failures only (once AC-1 is changed), and a peer budget behind a trusted-proxy setting.
- HSTS and `nosniff` headers on the TLS listener.
- Worker `request` refusals listed in the earlier review that are still missing: wrong backend or machine in the scope, request before `welcome`, an owner-only op from a non-owner.
- A packaged-service smoke in CI-less form: a script that does the container steps above (install, modes, `systemctl show`, TLS key refusal, upgrade checksum refusal), so a release runs it once on a throwaway host.
