# Stage 8 package and functional acceptance

Task: CLO-674. Tested source: `de81b74cb1a457a60c3b269510d6f70139507e0c`,
December 8, 2026, macOS arm64 with Docker Ubuntu 24.04 aarch64 and Bun 1.4.4.
Package was built before the only source change: correcting a stale audit test's
expected events. No production implementation changed. Canonical plan and task
status remain parent-owned. This record is partial acceptance, not Stage 8 completion.

## Observed checks

- `./clowdy server build linux-arm64`: exit 1. Direct bundler invocation exposed
  missing generated `@clowdy/icons/14`. `bun run --cwd packages/icons build`:
  exit 0. No product defect fix was needed.
- `bun apps/daemon/scripts/server-bundle.ts /tmp/clo674-package-build 8.0.0 linux-arm64`:
  exit 0. Tarball SHA-256:
  `d54c1a637eb9acbb6ebc2cc31abb5cd37ee9f5750ce0da068dd6e000cda325b5`.
  Version 8.0.0 is a disposable fixture version, not a release.
- `bash apps/daemon/server/test-host/host.sh up clo674-package 22674`: exit 0.
  Copied the package with `docker cp`, then used `host.sh ssh` to unpack it and
  run `install.sh --roles backend --fresh-only`: exit 0. The systemd user backend
  was healthy at loopback port 33013. No daemon role or desktop was required.
- SSH forwarded local port 53674 to that service. `bun /tmp/clo674-evidence/check.ts`:
  final exit 0. Provisioned administrator and two Organizations through the
  packaged CLI. Exercised setup, password login, Selected invitation registration,
  existing-account All invitation acceptance in another Organization, same-named
  Spaces, member creation denial, policy save, Marketing profile management/read
  boundaries, archive/restore, membership removal with other Organization retained,
  logout denial and recovery revoking an existing administrator session.
  First attempt failed an incorrect harness assumption that the administration
  directory omits archived Spaces; it deliberately returns them for restoration.
  Corrected the harness to assert `archivedAt`, then reran with fresh synthetic accounts.
- `node /tmp/clowdy-stage4-browser/clo674.mjs`: exit 0. Installed headless Google
  Chrome on macOS signed in to the packaged page, opened the exact Organization /
  Space route and rendered Marketing. Capture: `/tmp/clo674-evidence/packaged-space.png`.
  This is functional observation, not the independent visual review.
- Generated populated v9–v12 SQLite fixtures by reusing the existing migration test
  fixture and its explicit schema transformations. Copied them to the disposable
  host and ran `docker exec clo674-package bash /tmp/migrate.sh`: exit 0. Each
  actual packaged backend process started, upgraded to 13, stopped cleanly,
  preserved two users, one Space and one task, and retained a mode-0600 backup
  reporting its original supported version. These are synthetic supported schemas,
  not databases populated by four historical installer releases.
- Bundled the actual schema-12 backend source from `d798b4e30` with `bun build`
  (exit 0), then ran it with packaged Linux Bun on the upgraded database: exit 1,
  explicitly refusing a database made by a newer version. It was not an old
  installer package and it was not represented as one.
- A second actual packaged backend ran in the same disposable host on port 33443
  with a disposable CA-signed localhost/127.0.0.1 certificate. SSH forwarded 53774.
  `bun /tmp/clo674-evidence/tls-check.ts`: exit 0, repeating the functional HTTP
  sequence with explicit CA trust and certificate verification. `curl --cacert
  /tmp/clo674-evidence/tls/ca.pem ... https://127.0.0.1:53774/`: exit 0, HTTP 200.
  No insecure TLS bypass or system trust-store modification was used.
- Bundled `/tmp/clo674-evidence/native.ts` with Bun (exit 0) and ran it using this
  checkout's Electron 45 binary, cwd `apps/desktop`, isolated `/tmp/clo674-electron-*`
  user data. Final exit 0: actual `BackendService`, native HTTPS client and Electron
  `safeStorage` completed sign-in, encrypted/decrypted the saved credential,
  kept plaintext out of both metadata and secret files, produced the exact registered
  Manage Space URL, and signed out with the secret removed. Browser opening was
  captured by the fixture; consent came from `approve.ts` over CA-verified TLS
  (exit 0). No renderer/IPC or OS browser delivery claim follows from this check.
  Initial harness stalled by awaiting app readiness at ESM top level; switching
  to the normal readiness callback resolved it. Only its own process was stopped.

## Focused checks and change

`backend-access.test.ts` expected an audit sequence from before Stage 5 added
Space creation events. Added the two events and moved the subsequent membership
assertion to its matching event. Independent reviewer found no defects and
repeated seven tests and Biome successfully.

All final commands exited 0:

- `bun test apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-invitations.test.ts apps/daemon/test/backend-browser-admin.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend-access.test.ts apps/daemon/test/backend-space-archive.test.ts apps/daemon/server/roles.test.ts --timeout 20000`: 75 tests, 499 assertions
- `bun run --cwd apps/daemon typecheck`
- `bunx biome check apps/daemon/test/backend-access.test.ts`

The first combined run had 73 passes and the stale audit failure; it also named a
nonexistent lifecycle test path. The final command above uses the actual archive
suite and passes. Package build exercises production web asset build. The server
guide now describes the administrator-to-member onboarding sequence.

## Artifacts and remaining acceptance

Synthetic harness sources and the old bundled backend are archived outside the
repository at `/Users/bionic/Clowdy/verification/CLO-674/functional-de81b74cb.tar.gz`,
SHA-256 `91258e72eb849e7960cf471610347e14e2eb755fd58f09b3dcf260b8704b3455`.
The archive excludes credentials, databases, private CA keys and user profiles.
Scripts use this checkout's absolute paths and the named disposable host; inspect
and adapt them before reuse. Runtime files, synthetic secrets, screenshot and test
log remain under `/tmp/clo674-evidence`. The named container and tunnels remain
available for continuation; stop only these fixtures after final acceptance.

Still unverified here: current packaged failed-upgrade recovery and preservation
of the post-upgrade backup; four historical package installers; second-member
assignment/refresh through normal desktop Tasks UI; private chat isolation through
normal supported running flows; two simultaneous backend accounts in the desktop;
renderer/preload/IPC sign-in and logout; OS browser delivery and browser trusted-CA
installation; native local-only startup and offline UI acceptance. Existing focused
source tests cover several of these backend contracts but do not replace those
flows. Windows, Safari, Firefox, x64 and other Linux distributions were not tested.
No full repository suite, real user data, running app, external host or real account
credentials were used. Independent Opus visual changes and their affected-flow
recheck belong to the parent coordination.

## Final integrated candidate after Opus review

Continuation tested `da46e99021434d2d7911fb11e4e71b2259a9370b`: merge of
`ce4a12da9` into this branch, preserving the preceding evidence and onboarding
changes. No further production source changes. The previous sections describe the
interim candidate; the observations below supersede their corresponding gaps.

### Final package and browser

`bun apps/daemon/scripts/server-bundle.ts /tmp/clo674-final-build 8.0.1 linux-arm64`
exited 0. SHA-256:
`3e2ceae669fe3418ebffab1f6c8465a9e472de7866dc0bed3b45363a3c84765e`.
Copied to `clo674-package`, unpacked and ran
`/tmp/clowdy-server-8.0.1-linux-arm64/install.sh --update-only` through `host.sh ssh`:
exit 0, healthy systemd backend on 8.0.1 with its existing synthetic data.
The second TLS backend was also stopped by its recorded fixture PID and restarted
using the new package entry, preserving its synthetic data and disposable CA.

`bun /tmp/clo674-evidence/final-check.ts` and
`bun /tmp/clo674-evidence/final-tls-check.ts` each exited 0 with fresh account names.
They repeated the prior administration/setup/recovery/invitation/access/lifecycle
sequence against the final package, HTTP and explicitly CA-verified HTTPS.

`node /tmp/clowdy-stage4-browser/clo674-final.mjs` exited 0: actual Chrome password
login, typing the real pending Electron verification code, explicit Authorize
desktop consent, completion page, and the final account page's This browser
session indicator. Screenshot: `/tmp/clo674-evidence/final-account.png`.
The old browser script initially timed out on the heading Organization, which
Opus intentionally replaced; no product defect was inferred from that stale locator.

`node /tmp/clowdy-stage4-browser/clo674-admin-final.mjs` exited 0. An independent
administrator session opened the exact Space route, selected Marketing, changed
its name to Marketing final and saved through the final browser editor. Capture:
`/tmp/clo674-evidence/final-admin-profile.png`.

### Actual Electron task UI against packaged backend

Built `/tmp/clo674-evidence/native-ui.ts` with
`bun build ... --target node --external electron --outfile /tmp/clo674-evidence/native-ui.mjs`
(exit 0). Ran this checkout's actual Electron 45 binary with
`--remote-debugging-port=53680 /tmp/clo674-evidence/native-ui.mjs`, cwd
`apps/desktop`, isolated temporary user data. Final process exit 0.
Vite ran from `apps/desktop` at port 53679; it was never started from the repo root.

The real main-process BackendService signed in a different ordinary member using
the Chrome consent above and real safeStorage. The hidden BrowserWindow loaded the
actual renderer with `?fixtures=static`. Only the daemon/usage data remained static;
the shared backend bridge was replaced by a small fixture preload/IPC wrapper
calling the real BackendService for requests, connections and Manage actions. It
used the actual final package's HTTP API, member credential, Spaces and task data.
This wrapper is disclosed: it is not the installed app's complete production IPC
registration/preload startup, and browser opening was captured instead of sent to
the OS browser. Production IPC paths are separately covered by the focused tests.

A synthetic task was created through the member's native API. After selecting its
real shared Space, the driver pressed the ordinary Tasks navigation button, opened
Final native assignment, pressed Change assignee and selected Marketing. A fresh
backend board read and the task store both showed the stable AI profile ID
`ai_d243a0aa-72c7-4fc6-8ef8-69a3001f07bc`. No execution was requested. The browser
administrator then renamed the profile; native polling refreshed both the assigned
label and the reopened picker to Marketing final without resetting the assignment.
Captures: `final-native-assigned.png` and `final-native-refreshed.png` in the evidence
folder. The first exploratory driver incorrectly searched for Assignee rather
than Change assignee and set panel state without pressing Tasks; correcting those
harness interactions exposed the normal controls, with no application fix.

Opened native Space Settings and pressed the actual Manage Space and Manage
Organization buttons. Through the fixture IPC wrapper, real BackendService checked
the registered backend/account/access and produced exactly:

- `/?organization=436eb8fc-dba0-4a9d-8a6d-871d0e2a1c77&page=space&space=661e669f-3c42-49f8-a013-4ebc3a58aad2`
- `/?organization=436eb8fc-dba0-4a9d-8a6d-871d0e2a1c77&page=overview`

Both used the saved origin `http://127.0.0.1:53674` and no credential in the URL.
Capture: `final-native-manage.png`. The wrapper's done operation signed out through
real BackendService and asserted the encrypted secret file was removed.

Repeated `/tmp/clo674-evidence/native.mjs` in real Electron against the final TLS
package with `bun /tmp/clo674-evidence/approve.ts` supplying CA-verified consent:
both exited 0. Protected storage, exact Manage route and sign-out passed again.

### Recovery, private chat and focused checks

Independent packaged recovery passed on a separate disposable host. The current
installer recovered a deliberately failed schema12→13 startup with expected exit 4,
kept the upgraded database and restored healthy compatible data. Successful upgrade
exited 0; incompatible ordinary rollback refused with exit 1; explicit backup restore
exited 0, preserving an account written only after upgrading in the saved schema13
copy. Full commands and limits: `stage8-recovery-checks.md`. This is actual package
recovery, not merely the earlier generic installer source fixtures.

`bun test apps/daemon/test/backend-chats.test.ts --timeout 20000 -t 'private chats stay private'`
exited 0: 1 test, 13 assertions. It uses normal supported HTTP chat routes, real
disposable fake-engine worker daemons and pairing, verifying private chat detail,
items, messages and listing isolation plus denied forged execution. It runs current
source rather than the Linux package; no direct database insertion creates the chat.
This is the precise private-chat coverage, not an additional packaged chat claim.

Final scoped commands, all exit 0:

- `bun run --cwd apps/web test`: 34 tests in seven files
- `bun test apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-browser-admin.test.ts --timeout 20000`: 15 tests, 131 assertions
- `bun run --cwd apps/desktop test -- src/main/backends/service.test.ts src/main/backends/ipc.test.ts src/main/backends/signIn.test.ts src/main/backends/administration.test.ts src/renderer/features/backends/SharedPreferences.test.tsx src/renderer/features/backends/BackendsPage.test.tsx src/renderer/features/backends/sharedSpaceDirectory.test.ts`: 103 tests, seven files
- `bun run --cwd apps/desktop typecheck`, `bun run --cwd apps/web typecheck`, `bun run --cwd apps/daemon typecheck`
- `bunx biome check` over authHttp, backend auth/access tests, all web source, the five changed desktop administration components and protocol backend contract: 32 files, no findings

Earlier unaffected schema evidence was reused, not rerun. No full repository suite.

### Final artifacts, cleanup and coverage limits

Sanitized fixture sources and recovery scripts:
`/Users/bionic/Clowdy/verification/CLO-674/functional-da46e9902.tar.gz`, SHA-256
`a4d7293fb8387f26d80476362b109b3e5be31129a7eead71bfea7565f6013c50`.
Runtime JSON with synthetic credentials, CA private keys and databases is excluded.
Final logs and screenshots remain under `/tmp/clo674-evidence`; recovery logs and
scripts are identified in the recovery record. Drivers are development fixtures
with absolute paths, not a supported product automation CLI.

Both `clo674-package` and the reviewer's `clo674-recovery` were removed with
`host.sh down`, exit 0, stopping all their services and foreground backend processes.
Both native Electron processes exited 0. The owned Vite PID was terminated; tunnels
ended when their container disappeared. A subsequent kill reported missing tunnel
PIDs (exit 2), and process/container inventory confirmed no owned fixture remains.
Other running containers and the user's running app were untouched.

Remaining limits: Windows, x64, Safari/Firefox and other Linux distributions;
actual OS browser delivery; adding a CA to the browser's OS trust store; complete
installed desktop shell/preload wiring; a packaged-worker private-chat run. Browser
consent was real Chrome over tunneled HTTP; authenticated TLS and protected storage
were real native/HTTP client checks with explicit CA trust. The whole-interface
visual review is the separate Opus record. Parent owns final acceptance and task
closure; these bounds must remain visible when deciding it.

Independent final evidence review found no factual corrections. It checked the
available logs, scripts, recovery exit codes and archive/package hashes, without
recreating removed hosts. Reproducibility limit: the archived native UI driver
contains initial connection/navigation only; assignment, refresh and Manage were
subsequent interactive CDP commands recorded above and in captures. The archive
therefore is not a single-command replay of that entire native flow.
