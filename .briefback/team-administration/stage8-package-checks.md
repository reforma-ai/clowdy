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
