# Docker device setup

**Goal** — Let desktop reach remote provisioning, make its Git failures actionable on both clients, and prepare required Linux packages at install time.

**Tasks** — `CLO-868`

**Status** — Complete. Live desktop and web interactions were outside the verification run.

**Decisions**

- On Ubuntu and Debian, install missing runtime packages automatically as root or via noninteractive sudo, with an administrator command on failure. Keep Clowdy's installation per user.
- Keep credentials scoped to the execution machine. Report known Git authentication and SSH host verification failures without including raw Git output.
- Keep the shared Space SSH remote. For Docker 1, reuse a local checkout cloned from the public HTTPS remote.

## Desktop transport

**Task** — `CLO-869`

- [x] Route Space provisioning over authenticated HTTP with time for the backend's worker deadline.
- [x] Verify the request and response through the desktop transport test.

**Files** — `apps/desktop/src/main/backends/interactive.ts` and its test.

**Commit** — `7b833722c`. Desktop transport tests, backend daemon tunnel tests, and desktop typecheck passed.

## Git failure diagnostics

**Task** — `CLO-871`

- [x] Explain missing Git, unverified SSH hosts and recognized authentication failures during provisioning.
- [x] Verify that only safe, actionable text reaches callers.

**Files** — `apps/daemon/src/workspace-provisioning/index.ts` and `apps/daemon/test/workspace-provisioning.test.ts`.

**Commit** — `7582a93a4`. Workspace provisioning tests and daemon typecheck passed. Docker 1 persisted the HTTPS checkout mapping and created a worktree from `next` in a temporary location.

## Linux dependencies

**Task** — `CLO-870`

- [x] Install missing role-specific dependencies before installing Clowdy on a supported host.
- [x] Surface the administrator command in desktop when the SSH install reports a dependency failure.
- [x] Verify the permission failure path and complete an installation on a disposable Ubuntu host.

**Files** — `apps/daemon/server/clowdy-server.sh`, its tests, `apps/desktop/src/main/remote/install.ts` and its test, and the Linux installation guides.

**Commit** — `8a5b688fe`. Server shell and role suites passed with one platform skip. Desktop SSH installer tests, typecheck and lint passed. Package `891-dev.202612230135` installed the five missing packages and started on clean Ubuntu 24.04 arm64 as root and with passwordless sudo limited to APT. Without sudo the installer printed the package command, exited with code 6, and created neither the active release link nor the launcher.
