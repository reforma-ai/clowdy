# Clowdy server for Linux

The Clowdy daemon as a per-user service on a Linux host you control. It keeps your chats, tasks, agents and terminals running when your laptop is closed. The desktop app reaches it through an SSH tunnel; the daemon listens on `127.0.0.1` by default. Backend enrollment is the primary way to connect machines across computers.

Clowdy installs for the account running the installer. The package is a tarball with the daemon, the collaboration backend, the Bun they run on, ripgrep, the system skills, an installer and the `clowdy-server` command.

## Install

See the [installation guide](../../../INSTALL.md#linux) for installing from the Clowdy desktop app over SSH, downloading a Linux release directly on the host, or running `./clowdy server install me@build-host` from a repository checkout.

Once unpacked manually or built with `./clowdy server build [linux-x64|linux-arm64]` (written to `apps/daemon/dist/server`), `install.sh` installs and starts `clowdy-daemon.service` for your user. Verify it with `~/.local/bin/clowdy-server status`. Use an SSH key that works without a password prompt and verify the host fingerprint before trusting it. See [host requirements](#what-the-host-needs).

## What the host needs

- Linux with glibc: Ubuntu 22.04+ or Debian 12+ on x64 or arm64. A systemd user manager is used when available (including automatic `loginctl enable-linger` bootstrapping for `root`, `docker exec`, `su` and cloud-init shells on systemd hosts). On hosts or containers without a systemd user manager, `clowdy-server` runs the daemon and backend as detached background processes (`setsid` or `nohup`) with logs under `<data>/logs/daemon.log` and `<backend data>/logs/backend.log`. Musl distributions (Alpine) are not tested; `clowdy-server run` starts the daemon in the foreground under whatever supervisor you have.
- `tar`, coreutils, and `flock` from `util-linux` are needed to unpack or install the package. The direct download also needs `curl` and a working HTTPS trust store.
- On Ubuntu and Debian, a fresh install or adding a role installs missing runtime packages via APT. Both roles need `ca-certificates`. The daemon also needs Git, an OpenSSH client for SSH Git remotes, and `libatomic1` for provider tools that run on Node.js. It installs `curl` when neither `curl` nor `wget` is available for provider setup. APT runs as root or through passwordless `sudo`. If it cannot install the packages, the script prints the package command for an administrator and exits with code 6. Run the installer again under the account that will use Clowdy.
- Install, update, and sign in to agents (`claude`, `codex` and the rest) from the app's Providers page or on the host as the same account. The service looks for them in `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.npm-global/bin` and the system folders. Private Git repositories use credentials available to the account that runs the daemon.
- A regular user with `sudo` rights rather than `root`: agents run with the rights of the account. The installer warns when it installs the daemon as root and goes on.
- Lingering for the account, so the service survives logout. The installer tries `loginctl enable-linger` itself and, if the host refuses, prints the exact command for someone with root.

### User account and sudo

When you install as a regular account you already own (for example `max`), Clowdy runs under that account and uses its existing `sudo` password whenever a terminal or UI installer (**Install browser**, **Settings → Tools**) runs `sudo`.

When the direct Linux installer (`install.sh`) creates a new `clowdy` account from `root`, it adds `clowdy` to the `sudo` (or `wheel`) group with a **locked password** by default:

- **Default (locked password):** neither agents nor terminals can elevate via `sudo`, keeping host OS changes isolated to `root`.
- **Password-protected `sudo` (recommended when you want UI/terminal package installs):** set a password during the installer prompt, or later as `root`:

  ```sh
  passwd clowdy
  ```

  With a password set, Clowdy's interactive terminals and UI installers prompt you for `clowdy`'s password to run `sudo apt-get ...`, while autonomous agents running in chats still cannot elevate on their own.
- **Passwordless `sudo` (dedicated trusted dev hosts only):** if you explicitly trust agents on an isolated machine to install OS packages or modify system configuration without a password prompt, add a drop-in file with `visudo -f /etc/sudoers.d/clowdy`:

  ```sudoers
  clowdy ALL=(ALL) NOPASSWD: ALL
  ```

  Note that passwordless `sudo` (even when scoped to `/usr/bin/apt-get`, because package scripts run as `root`) gives agents full control of the host. Do not enable it on a machine that also hosts shared services, production data, or the collaboration backend.

## Roles

A host runs one or both roles, each as its own systemd user service with its own data folder and settings file:

| Role | Service | What it does | Data | Settings |
| --- | --- | --- | --- | --- |
| `daemon` (the default) | `clowdy-daemon.service` | Runs agents, terminals and worktrees. It is also the execution machine: it connects out to every backend it is paired with | `~/.local/share/clowdy/daemon` | `~/.config/clowdy/server.env` |
| `backend` | `clowdy-backend.service` | Holds accounts, Organizations, Spaces, tasks and machine pairings (`src/backend/README.md`). Runs no agents and needs no provider | `~/.local/share/clowdy/backend` | `~/.config/clowdy/backend.env` |

```sh
./clowdy-server-<version>-linux-<arch>/install.sh --roles daemon,backend   # both on one host
./clowdy-server-<version>-linux-<arch>/install.sh --roles backend          # a backend host with no agents
clowdy-server roles                       # the roles and their services
clowdy-server roles set daemon,backend    # start the roles added, stop and disable those left out
```

`install` without `--roles` keeps the roles of the installation, and an installation made before roles existed runs the daemon only. `roles set` refuses to drop the daemon while runs are active, unless `--force`. A role that is left out keeps its data and settings, so adding it back picks them up.

Give the backend its own data folder outside the daemon's folder and outside any parent of it. The backend folder holds the endpoint, private local credentials, and task attachment payloads. SQLite is the default backend database and lives there as `backend.sqlite`. The SQLite backend upgrades supported schema versions through version 33 with private recoverable backups.

The backend listens on `127.0.0.1` on the port that `install` wrote into `backend.env` (`CLOWDY_BACKEND_PORT`). The port stays fixed because paired machines keep the URL they paired with: without it the backend would pick a new port at every start and they would stay offline. To reach it from other machines, set `CLOWDY_BACKEND_HOST`, `CLOWDY_BACKEND_TLS_CERT`, `CLOWDY_BACKEND_TLS_KEY` and `CLOWDY_BACKEND_ALLOWED_HOSTS` in `backend.env` (a Tailscale name works as an allowed host). The backend refuses an address beyond loopback without TLS.

For a public deployment, serve HTTPS either directly from the backend (with a trusted certificate for the public name and a private key readable only by the service account) or behind a loopback reverse proxy (`CLOWDY_BACKEND_TRUST_PROXY=1` with `CLOWDY_BACKEND_HOST=127.0.0.1` and `CLOWDY_BACKEND_ALLOWED_HOSTS` naming the public host). In trusted-proxy mode, the backend honors `X-Forwarded-Proto` and `X-Forwarded-For` from loopback proxies and refuses administrative bearer requests carrying forwarded headers. Configure the public address before pairing workers. Keep the administrator credential on the server. Shared workers belong in dedicated team environments without personal credentials or production access. Protect the default and release branches on GitHub.

### Hosted PostgreSQL

Set `CLOWDY_BACKEND_POSTGRES_URL` in the backend's private `backend.env` to use a dedicated PostgreSQL database. The backend initializes an empty database or verifies an existing Clowdy PostgreSQL schema before it publishes an endpoint. Keep a single backend process for each database so machine connections and in-flight requests stay with their server.

When moving an existing backend, pause writes and use the [snapshot importer](../src/backend/postgres/README.md). Preserve `local-credentials.json` and `task-attachments` with the backend data directory. Verify the restored identity, credentials, and attachments before reopening traffic.

Take a PostgreSQL-native backup before upgrades. Rehearse restoring it to a separate database together with the attachment files. Use the database recovery procedure to switch releases or restore a PostgreSQL backup. After the switch begins accepting writes, account for those writes before returning traffic to an older database.

### Backend administration

Sign-in and enrollment requests are rate limited by peer (an IPv4 address or an IPv6 /64 network) and account. Users on a shared network may encounter a temporary limit; retry after 60 seconds. Admin and worker credentials do not yet support automatic expiry or rotation. Credential reset revokes user sessions without changing the password.

Administration and pairing, on the host:

```sh
clowdy-server backend admin users                     # also user-create, user-disable, user-enable, account-setup, account-recover, credential-reset, audit
clowdy-server backend admin org-create <name> <admin-user-id>   # an Organization with its first administrator
clowdy-server backend admin member-set <org-id> <user-id> member <space-id>,<space-id>   # Selected Spaces; `all` for every Space
clowdy-server backend admin pairing-create <user-id>  # a one-time code, 10 minutes
clowdy-server pair [--code <code>] [--url <backend-url>] [--name 'build host'] [--ca cert.pem]
clowdy-server machine memberships
clowdy-server machine client-trust <backend-id>
clowdy-server machine client-trust <backend-id> <request-id>
```

`backend admin` with no command lists them all. `team-create` is an older name of `org-create` and also needs the first administrator. It signs in with the administrator credential from the backend's own folder (and `CLOWDY_BACKEND_CA` from `backend.env` for a self-signed certificate); it never opens the database. `machine` pairs this host's daemon with a backend, on this host or another one; the running daemon connects within seconds.

To confirm the first remote-control client from its enrolled Linux host, find the backend ID with `machine memberships`, then list pending requests with `machine client-trust <backend-id>`. Pass the request ID to show its short-lived code and enter the code on the client asking for approval.

## Commands

Commands without a role name act on the daemon, and refuse on a host whose roles leave it out.

| Command | What it does |
| --- | --- |
| `clowdy-server status` | The service state, and what the running daemon answers: process, port, protocol, version, active runs. Exit code 0 when the daemon is healthy. It never prints the token. |
| `clowdy-server start`, `stop`, `restart` | Control the systemd service, or the detached background process on hosts without a systemd user manager. `stop` and `restart` warn when runs are active, because they are interrupted. |
| `clowdy-server logs [-f] [-n <lines>]` | The daemon's output, from `journalctl --user -u clowdy-daemon`, or `<data>/logs/daemon.log` without systemd. |
| `clowdy-server run` | The daemon in the foreground, with the environment the unit gives it. Refuses while the service runs. |
| `clowdy-server auto-update status\|on\|off` | Read or change the installation's automatic update setting. The app's device setting uses the same choice. |
| `clowdy-server upgrade <tarball> [--force]` | Install a newer package beside this one and switch to it. See below. |
| `clowdy-server rollback [--restore-backup] [--force]` | Switch to the previous release, putting back the pre-upgrade databases with `--restore-backup`. |
| `clowdy-server backup [<file>]` | A consistent copy of the database (`VACUUM INTO`), while the daemon runs. |
| `clowdy-server uninstall [--purge]` | Remove the services and the releases. |
| `clowdy-server roles`, `roles set <list> [--force]` | The roles of this host; start the roles added and stop those left out. |
| `clowdy-server backend status\|start\|stop\|restart\|run\|logs\|backup [<file>]` | The same for the backend service. `backend backup` copies `backend.sqlite` into `<backend data>/backups/`. |
| `clowdy-server backend admin <command>` | The backend's administrative CLI. |
| `clowdy-server pair [--code <code>] [--remote-access] [--url <url>] [--name <name>] [--ca <pem>]` | Enroll with a code or authorize this host in a browser (`remote` is an alias). With `--code`, add `--remote-access` to enable full workspace access from trusted clients on supported backends. |
| `clowdy-server machine pair\|remote\|memberships\|leave\|link\|unlink` | This daemon's pairings with backends, and project links to Spaces. |
| `clowdy-server machine client-trust <backend-id> [request-id]` | List pending client confirmations or show the code for one request from this enrolled host. |
| `clowdy-server --version`, `help` | The version of this package; the command list. |

Exit codes: 0 done, 1 failed, 2 usage, 3 refused because runs are active, 4 the new version did not start and the old one was put back (with the backend's pre-upgrade database when the new one had upgraded it), 5 the old version did not start either, 6 required host packages could not be installed.

## Upgrade and roll back

### Automatic updates

New managed execution devices installed from an official release update automatically, from the channel they were installed from. The release channel the owner chooses for their account in Settings → About replaces it: an app of the owner delivers the choice, and the server keeps it in `release-channel` beside its other settings. The server verifies the new channel with a key from its own signed package, and going back to Stable waits for a higher version. Existing installations stay off when they upgrade. The device setting in Devices or `clowdy-server auto-update on` or `off` changes the persisted choice. Hosts that also run the collaboration backend, externally supervised daemons started with `clowdy-server run`, and local packages built from source keep their operator-managed update lifecycle.

The Linux package checks for a higher release number shortly after startup and about once an hour after each check. It uses the release public key packaged with the server to verify the announcement, the versioned server manifest, and the archive for its own architecture before unpacking. A systemd user timer runs the check independently of the daemon. On hosts using Clowdy's background-process launcher, checks run while the daemon is running.

On Stable, eligible packages come from the stable OTA channel and the latest stable desktop release. On Canary they come from the server announcement published when relevant changes land on `main`. When a release changes the daemon protocol, update older desktop apps before connecting them to an upgraded host.

Manual updates requested from the app and automatic checks prepare one verified archive while chats run, then wait for the first safe idle window. Closing the app does not cancel the request. Waiting does not block new runs or hold the installation lock. Queued and waiting runs, queued and active workflows, pending Autopilot turns, and Git writes all postpone activation. The installer reserves admission only when that work is idle, then uses the manual upgrade's database backup, restart, and health checks.

The request, operation ID, log, and signed archive survive updater and daemon restarts. A watchdog retries stopped preparation or waiting workers at most five times, at intervals of at least 15 seconds. A completed archive is verified again before activation rather than downloaded again. A changed installed release or channel cancels pending work, as does switching automatic updates off for a periodic request. Manual requests remain independent of that setting. A stopped or externally supervised daemon is never restarted by this lifecycle. An updater interrupted during activation reports a failure for inspection instead of repeating an uncertain switch. A failed or manually rolled-back release is skipped until a newer release is published. Manual upgrades can still install any supported package. The server keeps installer output in `server-update-<id>.log` in the installation directory. Review release checks in `journalctl --user -u clowdy-server-update.service` or the daemon log when using the background launcher.

### Manual upgrades

```sh
clowdy-server upgrade clowdy-server-<version>-linux-<arch>.tar.gz
```

If a `.sha256` file sits beside the tarball, it is checked first. Then:

1. The installer refuses the update if the daemon reports active runs (exit 3) or its health is unavailable. It checks again immediately before switching, including when `--force` is given. A run that starts after the last check can still be interrupted by the restart.
2. The new release is unpacked beside the old one and its Bun is started once, to catch the wrong architecture or libc.
3. The database is copied to `<data>/backups/pre-upgrade-<time>-from-<old>.db`.
4. `current` moves to the new release in one step, the unit is rewritten if the new release changes it, and the service restarts.
5. The daemon has 30 seconds to answer as the new version. If it does not, `current` goes back, the old release restarts, and the command exits 4. If the old release cannot start either, the copy from step 3 is put back and it is tried once more (exit 5 if that fails too).
6. The previous release and the two newest pre-upgrade backups are kept. Backups you made with `backup` are never deleted.

The steps above are the daemon's. A host without the daemon role skips its checks and copy.

### The backend database

The backend's schema is `PRAGMA user_version` of `backend.sqlite`. Release by release:

| Database | What a backend does with it at start |
| --- | --- |
| Its own schema | Opens it |
| Schema 9 → 10 | Writes a copy of it beside the database (`backend.v9-<time>-<id>.sqlite`, 0600), then upgrades it in one transaction: every account, Organization, Space, task and pairing stays, and existing members keep access to all Spaces. A failure leaves the schema 9 database as it was |
| Schema 10 → 11 | Writes a compatible `backend.v10-<time>-<id>.sqlite` copy, then adds authentication and credential lifecycle records in one transaction. Existing accounts and credentials remain. |
| Schema 11 → 12 | Writes a compatible `backend.v11-<time>-<id>.sqlite` copy, then adds invitation records in one transaction. Older supported databases upgrade through each step. |
| Schema 12 → 13 | Writes a compatible `backend.v12-<time>-<id>.sqlite` copy, then adds the shared Space archive timestamp in one transaction. |
| Schema 13 → 14 | Records the issuing authority for invitations, with a private backup. |
| Schema 14 → 15 | Adds verified email, email links and self-service Organization records. |
| Schema 15 → 16 | Adds provider identities and social sign-in records. |
| Schema 20 → 21 | Writes a compatible `backend.v20-<time>-<id>.sqlite` copy, then adds an empty table of full machine workspace grants in one transaction. Existing machine shares, restrictions and Space grants keep their meaning and give nobody workspace access. A failure leaves the schema 20 database as it was |
| Schema 21 → 22 | Writes a private compatible backup, then adds workspace session invalidation counters in a transaction. Grants and scoped access retain their meaning |
| Schema 22 → 23 | Writes a private compatible backup, then adds records for worktree removal reservations, progress and chat disposition in a transaction. Existing chats are preserved |
| Any unsupported schema, older or newer | Refuses it and does not start. Older releases cannot open a newer schema or widen what Selected Spaces allow |

With the backend role, `upgrade` (and `install` over another version) does this with the backend:

1. A package older than the installed one is refused before anything changes, because the newer release may have upgraded the database and an older one cannot open it. Go back with `rollback` instead. `--force` tries the older package anyway: when its backend refuses the database, the upgrade goes back as in step 5 and the database is not touched.
2. When the backend service runs (or restarts after a crash), it is stopped, and its database is copied to `<backend data>/backups/pre-upgrade-<time>-from-<old>.db`. The copy is taken while nothing writes, so it is exactly the database the new release opens. `state` records the copy, the release it was taken under, and its schema version. A copy that fails starts the backend again on the old release and changes nothing. A backend that runs outside the service (`backend run`) is copied while it writes, and keeps running the old release until you restart it.
3. After the daemon, the backend starts on the new release, which upgrades a compatible older database as above, and has 30 seconds to answer.
4. If the daemon fails first, the backend starts again on the old release, with its database untouched.
5. If the backend does not answer, it is stopped and `current` goes back. When the new release had changed the database's schema, the database as it left it is copied to `backups/failed-upgrade-<time>-to-<new>.db` and the pre-upgrade copy goes in its place: anything written on the new release is in that copy only. A database that cannot be copied aside, or a backend that does not stop, is never replaced: the backend is not started again on the old release and the command exits 5. Otherwise the old backend starts and the command exits 4.

A backend that was not running is left stopped, and its database is upgraded at its next start. Nothing checks that start, so a `--force` downgrade with the backend stopped says so, and `rollback` is the way back if the backend then refuses the database. A version that is not numeric (`1.2.3-dev.1`) cannot be compared, so it is never refused as older.

`rollback` with the backend role reads the schema version of the database first. When the newer release upgraded it since the copy, the release before cannot open it, so a plain `rollback` is refused and changes nothing. `rollback --restore-backup` then stops the backend, copies the database to `backups/before-rollback-<time>-from-<current>.db`, puts the pre-upgrade copy back, switches release and starts the backend again. What was written since the upgrade is lost from the database and kept only in that before-rollback copy. It refuses while a backend runs outside the service, and changes nothing when the backend does not stop or the copy cannot be taken. A backend database whose schema did not move is not put back, so it keeps what was written since; on a host with both roles `--restore-backup` then puts back only the daemon's database.

Upgrading a schema 9 host: run the new package's `install.sh` (or `install --update-only` of the unpacked package), not the `clowdy-server upgrade` of the release installed now. The installed release's `upgrade` predates this recovery: it copies the backend while it runs and, if the new backend fails after the schema change, goes back without putting the copy back, which leaves the backend down until you restore the copy by hand (stop it, keep `backend.sqlite`, put the copy in its place, remove `backend.sqlite-wal` and `-shm`, start it).

The pre-upgrade copies older than the two newest are pruned at each upgrade, except the ones `state` records for `rollback --restore-backup`. Copies made with `backup` or `backend backup`, `before-rollback-*` and `failed-upgrade-*` copies, and the backend's own `backend.v9-*.sqlite`, `backend.v10-*.sqlite`, `backend.v11-*.sqlite` and `backend.v12-*.sqlite` are never deleted: remove them yourself once they are no longer needed.

### Rolling back

`clowdy-server rollback` switches to the previous release and restarts. A newer release may have migrated the daemon's database in a way the older one cannot read; `rollback --restore-backup` puts back the copy taken before the last upgrade (what is in the database now is saved first as `before-rollback-*.db`), and loses the changes made since the upgrade. A plain `rollback` keeps the record of that copy, so when the release it went back to cannot open the database, running `rollback --restore-backup` next puts the copy back under that release without switching again.

`install --fresh-only` refuses an existing installation or retained data. `install --update-only` requires an existing installation, compares numeric versions under the installer lock, refuses an unknown or newer installed version, and leaves an equal version unchanged. Ordinary reinstall of the same version is also a no-op.

If the last health check refuses, the existing release and service stay in place and the backup is retained.

`install`, `upgrade`, `rollback` and `uninstall` take a lock on the installation (`flock` on `server/.lock`, held for as long as the command runs), so a second one at the same time is refused instead of racing the first. A command that was killed can leave half-unpacked folders behind.

## Settings

The unit is rewritten at every install and upgrade, so keep your own settings in `~/.config/clowdy/server.env` (mode 0600, created by the installer), one `KEY=value` per line, read at every start. Examples: `CLOWDY_ENGINE=claude`, `CLOWDY_DATA_DIR=/srv/clowdy/data`, `PATH=...`, an API key an agent needs. The variables are the daemon's (see `apps/daemon/AGENTS.md`, Environment). Restart the service after a change.

### Device browser preview

On a Linux device, Clowdy looks for Chrome or Chromium when it opens a page. If the browser is missing on a supported Debian or Ubuntu device, the machine owner can choose **Install browser** in the Browser panel. The installation runs in a terminal on that device, may ask for the device's `sudo` password, and opens the requested page when it finishes. The daemon can pick up the installed browser without a restart. Other Linux devices can bring their own Chrome or Chromium.

When a root daemon discovers Chromium automatically, its first preview creates the local `clowdy-browser` system account to run the browser. This needs `useradd`, `setpriv` and a policy that permits Chromium's unprivileged namespace sandbox. Set `CLOWDY_HOSTED_BROWSER` in `~/.config/clowdy/server.env` to use an explicit executable or launcher with its own sandboxed configuration. Restart the daemon to apply the override. A remote connection needs a daemon and Cloud relay that support the preview and setup workspace operations.

As the machine owner, open **Browser** on a worktree served by that device and enter a URL. The hosted tab opens `localhost` on the Linux device. Back and Forward use Chromium's history and Reload refreshes the current page. The device-size picker applies emulation on the device. Auto follows the size of the Browser panel while the preview streams, and uses an 800 × 600 viewport otherwise. You can type, select text and drag within the page. A device keeps at most three hosted tabs open. A tab closes after 60 seconds without use, and its temporary profile is discarded with it. On a supported device connected through Cloud, an agent can open a page or attach to the selected tab after site approval. Saved tabs are outside this preview.

## Agents on the server

With the app connected to this host (Settings > Connections), Settings > Providers lists the agents found on the host and works on them there: Install, Update and Sign in run on the host, as the account that runs the service. What the host needs for each button:

| Button | What it runs | What the host needs |
| --- | --- | --- |
| Install, a copy Clowdy makes (Codex, Kimi Code, Copilot, OpenCode, Pi) | `npm install` into `<data>/provider-clients/<id>`, with the install scripts off | Node.js and npm from you (`~/.local/bin` or the system `PATH`; Kimi Code and Pi need 22.19 or newer), or nothing: Install then first puts a private copy of the newest LTS from nodejs.org in `<data>/node/<version>`: no root, nothing system-wide, your own Node.js stays first wherever it works. Download over https, SHA-256 checked against nodejs.org's `SHASUMS256.txt` (which is not verified with its GPG signature), at most 100 MB, the archive listing checked before it is unpacked. On arm64 and x64 Linux that Node.js needs `libatomic.so.1`: on Debian and Ubuntu `sudo apt install libatomic1`, which a bare image lacks and the card says so when it fails |
| Install, the vendor's script (Claude Code, Grok, Antigravity, Hermes) | the script of the vendor, fetched by the daemon over https and run by `bash` | `bash`; Claude Code's script also `curl` or `wget` (its own message says so when neither is there); Hermes needs the `libatomic1` package (Debian and Ubuntu: `sudo apt install libatomic1`, which a bare host lacks and the script cannot add without a password) |
| Update | the CLI's own updater (`claude update`, `codex update`, `grok update`, `agy update`), or a newer npm copy for the ones Clowdy made | what the CLI's updater needs, such as npm for a Codex that npm installed |
| Sign in | the vendor's login on the host; the app shows its link and code, and you finish it in the browser of the Mac | see below |

The browser is on the Mac, never on the host, so a login that sends the browser back to `localhost` cannot finish there. The daemon uses the device-code login where the vendor has one:

| Agent | On a server |
| --- | --- |
| Codex | `codex login --device-auth`: a link and a code. The ChatGPT account or workspace must allow device-code sign-in |
| Kimi Code, Copilot, Hermes | their own device-code login (`kimi login`, `copilot login --device-code`, `hermes auth add nous --type oauth --no-browser`): a link and a code |
| Grok | `grok login --device-auth`: a link with no code, and it finishes by itself |
| Claude Code, Antigravity | the login (`claude auth login --claudeai`, `agy acp --login`) prints a link and waits on its standard input for the code the page shows: the card shows the link and a box, and what you paste goes to the program on the host and nowhere else (it is never logged or shown again) |
| Pi, OpenCode | a login only a terminal runs (Pi's `/login` menu; `opencode auth login` picks an integration and a method, and OpenAI has a method named `chatgpt-headless`): the card has **Sign in in terminal**, which opens a terminal on this host, in the personal space, with the command already typed and run, so you never need an ssh connection of your own. The terminal ends when the login does and the card reads the sign-in again |

An agent that has an API key variable can also use it: put it in `~/.config/clowdy/server.env` (see Settings below) and restart the service.

## Connections and optional SSH tunnels

Enroll machines with a collaboration backend for scoped shared chats and history. Prefer a private VPN or an SSH tunnel for access across computers; enrollment does not require public exposure.

The existing Linux installation over SSH and desktop SSH tunnel remain supported. SSH forwards the daemon's loopback transport and authenticates the host; it does not use the retired Direct API-key listener. An operator may also tunnel a backend's configured loopback port with SSH and use that forwarded backend address. This is optional and does not enable a network listener or change backend membership, machine grants or permissions.

Legacy Direct connections, incoming-access controls and Direct server commands have been retired. Existing saved connection records, credentials and stored settings remain on disk and are not converted to SSH or deleted. They no longer open a listener or connect. Choose this computer, enroll the machine with a backend, or configure SSH explicitly.

An enrolled device can provide workspace access to approved clients when remote access and membership permit it. See the [device transport map](../../../docs/architecture/device-transport.md) for the authorization and capability boundaries.

## Web pages

The package ships the backend's web pages in `web/` (built from `apps/web`), and a backend with them serves them at its own address: `/`, `/login`, `/signup`, `/forgot-password`, `/reset-password`, `/desktop-authorize` and the files under `/assets/`. The page supports individual account setup, recovery, sign-in, session revocation and desktop consent. It also supports invitation acceptance, Organization administration and shared Space settings. A backend run from source has no `web/` folder and serves no page unless `CLOWDY_BACKEND_WEB_DIR` in `backend.env` points it at a build of `apps/web`.

Only those files answer, and only to `GET` and `HEAD` from an allowed host. The dedicated `/auth/*` boundary accepts same-origin browser requests with its session proof and CSRF protection. Native `/v1/*` routes still refuse browser Origins. The pages come with a content security policy that allows only the backend's own files, `no-referrer`, `nosniff` and no framing.

To open the page:

- **Through SSH**, with the backend on loopback (the default): `ssh -N -L 127.0.0.1:8080:127.0.0.1:<CLOWDY_BACKEND_PORT> me@host` on your computer, then open `http://127.0.0.1:8080/`. The traffic is plain HTTP only inside the tunnel. No certificate is involved.
- **Directly over TLS**, with `CLOWDY_BACKEND_HOST`, the certificate and `CLOWDY_BACKEND_ALLOWED_HOSTS` set as in Roles: open `https://<name>:<port>/`, where `<name>` is the host's address or a name in `CLOWDY_BACKEND_ALLOWED_HOSTS`. Any other name gets 403. The name must resolve on the browser's computer and on the host, and the certificate's subject alternative names must hold it.

The browser must trust the certificate. Use one from an authority it already trusts (`tailscale cert` gives one for a `ts.net` name), or add your own authority or self-signed certificate to the trust store of the computer that runs the browser: on macOS, Keychain Access with **Always Trust**; on Windows, Trusted Root Certification Authorities; on Linux, the system store or the browser's own (Firefox keeps a store of its own everywhere). Do not click through a certificate warning: the page carries account credentials.

At the commit that added the pages, the package was built for linux-arm64, installed with the backend role in a Docker Ubuntu 24.04 host (`test-host/host.sh`), upgraded to two later builds, and opened in a separate headless Google Chrome on macOS with a new profile. Through an SSH tunnel to the loopback backend, and over TLS by hostname with a disposable self-signed certificate, the page rendered with the design system's styles and Onest font in light and dark, with no console error, no content policy violation, no cookie and no storage. Without trusting the certificate, Chrome refused the page (`ERR_CERT_AUTHORITY_INVALID`) and curl exited 60. Through the same listener, the API answered 403 to a request with an `Origin`, 401 to one without a credential, and an unknown host name got 403. Not run: x64, other distributions, a Tailscale or public authority certificate, a trust store set up by hand, Safari, Firefox, Windows and Linux browsers.

### Account setup and desktop sign-in

Use the administrative CLI on the backend host; no mail service is required:

```sh
clowdy-server backend admin user-create Alice
clowdy-server backend admin org-create Example <user-id>
clowdy-server backend admin account-setup <user-id>
```

`user-create` returns the user ID and a member credential. Keep credentials private.
`org-create` makes that user the first Organization administrator. `account-setup`
returns a one-use token, valid for 30 minutes. Give the intended person a link to
`<backend-origin>/#setup=<token>` through a private channel. The page removes the
fragment immediately and asks for a login and a password of 6–256 characters.
Hosted backends default to closed registration. Existing token-only users use the same setup path when browser authentication is enabled.

After signing in at the backend address:

1. Select the Organization provisioned by the CLI. Open People to invite a person,
   choose Member with All or Selected Spaces, or Admin with access to all Spaces,
   then deliver the one-use invitation link privately. An existing account accepts while signed in;
   a new person creates an individual login and password, then signs in.
2. Create a Space from the Organization page. Organization administrators create
   shared Spaces and edit Organization policy; members cannot create them. Selected
   access includes only the named Spaces, including when another Space is created later.
3. Open the Space to edit its policy overrides.
4. Remove a membership from People to withdraw that Organization's access. The
   account and memberships in other Organizations remain. Delete a
   Space on its page once nobody needs it: everything the server keeps for it goes,
   and there is no way back except a database backup.

The browser works without a desktop running. Initial administrator provisioning remains a server CLI operation. Verified public accounts can create their own Organizations when public registration is enabled. Each backend has its own
accounts and sign-in sessions, even when display names match.

For recovery, run `account-recover <user-id>` and deliver the new link in the same
way. Saving the password consumes the link and revokes existing browser sessions
and member credentials. Both commands replace outstanding links for that account.
An administrator can disable an account with `user-disable <user-id>`.

In desktop Settings → Backends, add the backend address and choose browser sign-in.
Type the code shown in Clowdy into the browser consent form. The browser sends no
reusable credential through navigation; main stores the returned desktop credential
in protected storage. Cancelling stops the pending request. Sign out revokes that
credential; if the backend cannot answer, retry when it is available. Sign out
before removing a connection when you also want to revoke its credential: Remove
forgets it locally. Signing in again replaces and revokes the previous credential,
including a pasted member credential that another device might share.

Browser sessions last seven days; desktop sign-in credentials last 90 days.
Legacy and CLI-issued member credentials retain their existing lifetime until
revoked. The web page can revoke individual sessions or credentials, or all account
access. Machine enrollment remains separate. Local solo startup needs no sign-in.

The browser keeps its session proof in origin storage and sends it together
with the session cookie. Desktop sign-in uses a separate, short-lived
authorization. The browser confirms the code and the desktop polls for the
credential. See the [auth boundary](../src/backend/authHttp.ts),
[session routes](../src/backend/auth/sessionRoutes.ts), and
[auth tests](../test/backend-auth.test.ts) for the current contract.

## Public account registration

Select the account policy using `CLOWDY_BACKEND_AUTH_MODE`:

- `token`: native bearer credentials only. Browser sign-in and registration are disabled; machine enrollment and existing bearer authorization continue to work.
- `closed` (hosted default): administrators provision accounts and invite users. Existing users can sign in.
- `public`: anyone can register with verified email or a configured social provider.

Set the canonical HTTPS origin
before enabling public registration. Public accounts
can create their own Organizations, up to ten per account, but must be invited
to join an existing Organization.

| Variable | Value |
| --- | --- |
| `CLOWDY_BACKEND_PUBLIC_URL` | External HTTPS origin, for example `https://cloud.clowdy.app` |
| `CLOWDY_BACKEND_AUTH_MODE` | `token`, `closed` or `public`; public requires mail or a configured social provider |
| `CLOWDY_BACKEND_PUBLIC_SIGNUP` | Legacy setting; used only when mode is not specified, and must agree with an explicit mode |
| `CLOWDY_BACKEND_MAIL` | `smtp` |
| `CLOWDY_BACKEND_MAIL_FROM` | Sender address, optionally with a display name |
| `CLOWDY_BACKEND_SMTP_HOST`, `CLOWDY_BACKEND_SMTP_PORT` | Mail server and port |
| `CLOWDY_BACKEND_SMTP_TLS` | `starttls` (default) or `implicit` |
| `CLOWDY_BACKEND_SMTP_USER`, `CLOWDY_BACKEND_SMTP_PASSWORD_FILE` | Optional credentials, configured together |
| `CLOWDY_BACKEND_GOOGLE_CLIENT_ID`, `CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET_FILE` | Google's OAuth web client |
| `CLOWDY_BACKEND_GITHUB_CLIENT_ID`, `CLOWDY_BACKEND_GITHUB_CLIENT_SECRET_FILE` | GitHub OAuth App for sign-in, separate from the GitHub App for Git operations |

Register the exact callback URLs with the respective providers:
`<public-origin>/auth/social/google/callback` and
`<public-origin>/auth/social/github/callback`.
Keep the secret files private. Configure providers independently; only configured
providers appear on the sign-in page. Provider registration requires a verified
email and does not merge accounts by email. Users sign in to an existing account
before connecting a provider. Desktop authorization still requires explicit consent.

With email delivery configured, users can register by confirming their email,
recover a password, and add or change their verified address. Existing username
accounts and invitation links without an email remain supported. Organization admins
can send invitations by email. An email invitation requires a matching verified
address, and recipients can create an account with that address even in closed mode.
Password recovery revokes existing
browser sessions and Desktop credentials.

Each email is sent as plain text with an HTML version (`src/backend/mailLetter.ts`,
the Reforma transactional layout with Clowdy's name). The Clowdy icon travels
inside the message as an inline image, and the HTML loads no fonts, images or
tracking from other servers. Its links use `CLOWDY_BACKEND_PUBLIC_URL`. The
development file capture writes the HTML into each JSON file beside the text.

For local testing only, set `CLOWDY_BACKEND_MAIL_DEVELOPMENT=1` and either
`CLOWDY_BACKEND_SMTP_TLS=none` for a disposable SMTP capture service or
`CLOWDY_BACKEND_MAIL=file` with an absolute `CLOWDY_BACKEND_MAIL_DIR`. Never
use development mail settings for real accounts.

## Team GitHub App merges

Full Autopilot can merge a linked PR through a Team installation when **Merge when ready** is on and an Organization administrator has allowed the operation for the repository in that Space.

Configure the collaboration backend with `CLOWDY_BACKEND_GITHUB_APP_ID` and `CLOWDY_BACKEND_GITHUB_PRIVATE_KEY`, the path to the App's private key file. Keep the file readable only by the backend account. The GitHub App installation needs access to the repository and **Contents: Read and write** for merging. On devices using only the Team installation, the backend also needs read access to **Pull requests**, **Checks** and **Actions** to see when a PR is ready. The operator of the server binds the installation to the Organization with `github-installation-bind <installation> <team>` (`POST /v1/github/installations`), which an administrator of the Organization cannot do.

Read the Space's current grants with `GET /v1/spaces/:space/github`. To opt in a repository, update its grant with `PUT /v1/spaces/:space/github` using the current revision and add `merge_pull_request` to the existing operations. Removing that operation withdraws the permission. The App performs a direct PR merge through GitHub's REST API, subject to the repository's checks and branch rules.

### Automations

The chats of automations use the same grants for all of their Git: `clone`, `fetch`, `push`, `create_pull_request` and `merge_pull_request`. A device then needs no GitHub sign-in for them. The App needs **Contents: Read and write** and **Pull requests: Read and write**, and **Checks** and **Actions** read for Merge when ready. A token is made for one repository and one operation and revoked after it. A grant still trusts every device that serves the Space with that repository, since agents run there as the user of the daemon.

### GitHub starts for automations

A pull request or a tag in its comments can start an automation. It is the same App with more settings. Without them Git works as before and the service is not offered.

| Setting | What |
| --- | --- |
| `CLOWDY_BACKEND_GITHUB_APP_SLUG` | The name in the address of the App, `github.com/apps/<slug>`. People tag `@<slug>` |
| `CLOWDY_BACKEND_GITHUB_APP_CLIENT_ID` | The client ID of the App, not that of the OAuth App for sign-in |
| `CLOWDY_BACKEND_GITHUB_APP_CLIENT_SECRET_FILE` | A private file with a client secret of the App |
| `CLOWDY_BACKEND_GITHUB_APP_WEBHOOK_SECRET_FILE` | A private file with the webhook secret |

Set all four together. They also need `CLOWDY_BACKEND_PUBLIC_URL`, browser accounts and the web pages. In the settings of the App:

- **Callback URL** `https://<server>/connect/github/callback` and **Setup URL** `https://<server>/connect/github`
- **Webhook** on, `https://<server>/v1/integrations/github/events`, with the same secret
- **Permissions**: beside those above, **Issues: Read** for the comments, **Checks: Read** for the checks that failed and **Members: Read** to see who owns an organization
- **Events**: Pull request, Issue comment, Pull request review, Pull request review comment, Check suite

An administrator of an Organization then connects GitHub in Settings → Organization → Connected services and needs no operator.

## Push notifications

A backend with keys for Google or Apple tells a signed-in phone about a chat that finished, failed or needs an answer while the app is closed. Without keys the phones keep the notifications they show themselves. The keys must belong to the project and the team that the phone apps are built with, so this is for Clowdy Cloud and not for a backend that serves the published apps.

Put the files beside the settings and let only the service account read them:

```sh
install -m 600 firebase.json ~/.config/clowdy/fcm-service-account.json
install -m 600 AuthKey_KEYID12345.p8 ~/.config/clowdy/apns-key.p8
```

Then name them with their full paths in `~/.config/clowdy/backend.env` and restart the backend:

| Variable | Value |
| --- | --- |
| `CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT` | Path to the JSON key of the Firebase service account, for Android |
| `CLOWDY_BACKEND_APNS_KEY` | Path to the `.p8` key from Apple, for iPhone and iPad |
| `CLOWDY_BACKEND_APNS_KEY_ID`, `CLOWDY_BACKEND_APNS_TEAM_ID` | The 10-character IDs of that key and of the team |

Web Push for installed mobile PWAs needs no external keys. On first backend startup, an ECDSA P-256 VAPID key pair is generated and saved in the database. PostgreSQL replicas share the same singleton row. Keep this database across upgrades and replicas so existing browser subscriptions keep working. The default contact subject is the configured public HTTPS origin, or `mailto:noreply@clowdy.app` for a local backend.

To supply your own VAPID identity, set all three variables together:

| Variable | Value |
| --- | --- |
| `CLOWDY_BACKEND_VAPID_PUBLIC_KEY` | Base64url, without padding, of the 65-byte uncompressed P-256 public key |
| `CLOWDY_BACKEND_VAPID_PRIVATE_KEY` | Path to a PEM PKCS#8 or EC private key file, or the unpadded base64url 32-byte P-256 private scalar |
| `CLOWDY_BACKEND_VAPID_SUBJECT` | A `mailto:` contact address or `https://` contact URL |

Partial settings, invalid keys, mismatched public and private keys, or invalid subjects refuse startup. Overrides do not replace the database's generated key pair. Changing the active pair requires browsers to subscribe again. Protect database backups and private key files as credentials. Web Push also requires outgoing HTTPS to each browser's push service. Payloads use [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291.html) encryption and [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292.html) VAPID authentication, with no extra dependencies.

Each platform is on only with all its settings. A part of the Apple ones, or a file that is missing or not valid, stops the start with a message that names the setting. The server needs outgoing HTTPS to `oauth2.googleapis.com`, `fcm.googleapis.com` and `api.push.apple.com`. The title of the chat passes through to Google or Apple and is not kept. `uninstall --purge` does not know these files: delete them yourself.

## Task attachment storage

Clowdy Cloud and backends with public registration default to a 1 GiB allowance for each Organization, including an account's personal Organization, and a 5 GiB free-space reserve on the attachment volume. All Spaces in an Organization share the allowance. The charge includes detached attachments, an estimate for filesystem allocation, and files awaiting deletion. When an Organization exceeds its allowance, existing attachments remain accessible and new uploads are refused. An upload also fails if the attachment volume would fall below the reserve.

Hosted backends can set `CLOWDY_BACKEND_ATTACHMENT_QUOTA_BYTES` and `CLOWDY_BACKEND_ATTACHMENT_RESERVE_BYTES` in `backend.env`. Both take nonnegative integer byte counts. Set a value to `0` to disable that limit. Private hosted backends default to both limits disabled.

## Text storage and request limits

Clowdy Cloud and backends with public registration also bound what one Organization stores as text, how often one account calls the API and how many machines it has. Other backends have these limits off. Set them in `backend.env` as nonnegative integers, where `0` turns a limit off:

| Setting | Default in the cloud | What it bounds |
| --- | --- | --- |
| `CLOWDY_BACKEND_TEXT_QUOTA_BYTES` | 268435456 (256 MiB) | Tasks, comments, history, labels, Space notes and icons of one Organization, with the answers kept for repeated requests |
| `CLOWDY_BACKEND_READS_PER_MINUTE` | 1200 | API reads of one account |
| `CLOWDY_BACKEND_WRITES_PER_MINUTE` | 300 | API changes of one account; an import counts as 30, a change of a Space itself as 10 |
| `CLOWDY_BACKEND_MACHINES_PER_ACCOUNT` | 5 | Machines paired by one account, also those connected over SSH |

An Organization over its text quota keeps everything it has. New tasks, comments, notes and Spaces are refused, edits go on up to 10% over the quota, tasks can still be archived past that, and reading, deleting and the retention settings always work. The size is measured from time to time and estimated in between. An answer stored for a repeated request is dropped after seven days, or after an hour when the Organization is full.

An account over its machine limit keeps the machines it has and can pair them again. A new one is refused until another is removed.

All windows and machines of an account share its request limits. The live connection of each machine has the same allowance of its own: past it the machine stays connected, and its reports on chats are written more slowly. Over a request limit the backend answers `429` with `Retry-After`, and the app and the agent tools send the change again later. For an account over the limit of its reads or its writes, the backend writes one line a minute to its journal (`journalctl --user -u clowdy-backend`) with the account's ID and the routes that used that limit up. A machine connection that is slowed down is not written there. Requests forwarded to a machine are not counted here: the tunnel has limits of its own.

## Where things are

| Path | What |
| --- | --- |
| `~/.local/share/clowdy/server/releases/<version>/` | One unpacked package each |
| `~/.local/share/clowdy/server/current` | The release the service runs |
| `~/.local/share/clowdy/server/state` | The previous release, and the last upgrade's database copies with the release each was taken under and the backend's schema version, for `rollback` |
| `~/.local/share/clowdy/server/.lock` | The lock of the commands above |
| `~/.local/share/clowdy/server/roles` | The roles of this host |
| `~/.local/share/clowdy/daemon/` | The daemon's data: `clowdy.db`, `daemon.json` (port and token, 0600), `backend-worker.sqlite` (pairings, 0600), `backups/`, `logs/daemon.log` (when running without systemd) |
| `~/.local/share/clowdy/backend/` | The backend's data: `backend.sqlite`, `endpoint.json`, `local-credentials.json` (0600), `backups/`, `logs/backend.log` (when running without systemd), and private `backend.v*.sqlite` copies for schema upgrades |
| `~/.config/systemd/user/clowdy-daemon.service`, `clowdy-backend.service` | The units |
| `~/.config/clowdy/server.env`, `backend.env` | Your settings, one file per role |

## What it exposes

The daemon binds `127.0.0.1` on a random port at every start. By default no other listener is enabled. The access token is generated at every start unless configured, and lives in `daemon.json`, readable by the account only. The unit also runs `clowdy-server prepare-data` before every start, which closes the data folder to everyone else (mode 0700), wherever `CLOWDY_DATA_DIR` in the settings file puts it (never the home folder or `/`). The desktop reads the port and token over the same SSH login that carries the tunnel. The control script talks to `/v1/health`, which needs no token, and does not read the token at all.

The service runs in the account's cgroup: stopping or restarting it ends its agents and terminals too. That matches what a daemon restart means anyway, since runs are interrupted and terminals closed.

## Uninstall

`clowdy-server uninstall` stops and disables the services (and warns when that interrupts runs) and deletes the units, the link and the releases. It removes the server folder only when it holds a `releases` folder or a `current` link, and refuses one that holds your home folder or, without `--purge`, the data folder. The data folder, the settings file and your projects stay, so installing again picks them up. `uninstall --purge` also deletes the data folders and the settings files, the backend's included when its folder holds a backend; it asks you to type `purge`, or takes `--yes` when there is no terminal. Lingering is left as it is: `loginctl disable-linger <user>` switches it off.

## Build and release

`bun apps/daemon/scripts/server-bundle.ts <outdir> <version> <linux-x64|linux-arm64>` writes `clowdy-server-<version>-linux-<arch>.tar.gz` and its `.sha256` (`sha256sum -c` format). It downloads the pinned Bun and ripgrep once, checks them against the hashes in `apps/desktop/scripts/bun-runtime.ts` and `ripgrep.ts`, and reuses `apps/desktop/runtime/<target>`. The x64 package carries Bun's baseline build, which runs on CPUs without AVX2. `.github/workflows/release-ota.yml` (`apps/desktop/scripts/publish-ota.ts`) builds, signs, and publishes these packages with `server-manifest-<version>.json` under release tag `server-<version>`. A shell release carries the same signed Linux assets as a bootstrap. Stable OTA publication also copies those files to the versioned server release for existing installers and version-pinned installs.

The files of the package:

| File | What |
| --- | --- |
| `clowdy-server.sh` | The control script, shipped as `bin/clowdy-server` (POSIX `sh`) |
| `install.sh` | Calls `bin/clowdy-server install` |
| `ctl.ts` | The helper the script runs with the bundled Bun, shipped as `lib/ctl.js`: unit text, health, backup |
| `unit.ts` | The systemd unit as text, with the escaping systemd needs |
| `test-host/` | A Docker host with systemd and sshd for trying all of this, see `test-host/host.sh` |
| `test-host/ssh-keys.sh` | Lets two such hosts log in to each other only with the SSH keys of this Mac, to try Settings > Security > SSH keys from this Mac by hand: `up`, then `ssh docker-2` in a chat or terminal of the first |

The package's `daemon/` folder also holds the roles' entries: `backend.js`, `backend-admin.js` and `machine.js` (`scripts/server-bundle.ts`). Its `web/` folder holds the backend's web pages, built by `apps/web`'s Vite config (see Web pages).

Tests: `bun test server` in `apps/daemon`. `test-host/backend-upgrade.sh` runs the backend's schema 9 to 10 upgrade on such a host with packages it names, on synthetic data: a failed upgrade, the upgrade, downgrades, a refused `rollback` and `rollback --restore-backup`. It passed with the backend role alone and with both roles, on Ubuntu 24.04 arm64, with 1.0.0 built from `bb4bfabe0` and 2.0.0 and 2.0.1 from `b82d98465`; the packages had no web assets. `test-host/host.sh` gives a Docker host on which the whole cycle of both roles has been run (install, pairing, backend restart, backups, upgrade, a release whose backend does not start, rollback, role changes, purge): Ubuntu 24.04 on arm64 only. x64 hosts and other distributions have not been run with the backend role.

## Integrated thin-client smoke test

`test-host/thin-client.ts` uses only the authenticated backend HTTPS API. Run it in a disposable fixture, never against an existing user or team:

1. Build the Linux arm64 server package and install it in two Ubuntu 24.04 Docker hosts using `test-host/host.sh`. Install `daemon,backend` on A and `daemon` on B. Give the backend a fixed port and a disposable TLS certificate with the Docker IP and test hostname in its SANs. Configure the allowed hosts and resolve the hostname from both hosts and the client. Use that certificate as the CA when pairing.
2. With `backend admin user-create`, make three fixture users (Alice, Bob and Eve) and a team with Alice as a team admin and Bob as a member; leave Eve outside. Pair A by hostname as Alice's personal machine and B by IP as Bob's, with neither shared yet. Both machines must be online. On A, set `CLOWDY_ENGINE=fake` and `CLOWDY_FAKE_SPEED=0` in `server.env`, restart the daemon, and create a bare Git repository with one commit at `/home/clowdy/origin.git`.
3. On a third container with Bun but no running daemon, copy the harness and the certificate into a private folder. Create a mode-0600 `state.json` with the HTTPS `url`, path to the CA (`ca`), `teamId`, and the member bearer tokens (`alice`, `bob`, `eve`). The harness adds fixture IDs to this file; do not publish it.
4. Run the three phases in order:

   ```sh
   bun thin-client.ts setup state.json
   # On A only: clowdy-server stop (leave the backend running)
   bun thin-client.ts offline state.json
   # On A only: clowdy-server start
   bun thin-client.ts reconnect state.json
   ```

The setup creates a Space, grants A, starts a task on A, and continues its team chat as Bob. The fake engine uses an explicit bound-task prompt because its general orchestration fixture currently fails on the obsolete `sort` argument to `task_list`. The harness waits for completed turns and checks Bob's message author, denial of access to an outsider and ungranted machine, offline reads of the actual task and transcript, the pending message, and its single delivery after A returns.

At integrated revision `a68e715d8`, all three phases passed in Docker on Ubuntu 24.04 arm64. The packaged roles also passed dual-role installation, switching to backend-only and back, backup, backend restart and worker reconnect. The TLS fixture returned HTTP 200 for the authenticated identity endpoint by direct Docker IP and hostname, HTTP 401 without a credential, and refused the untrusted certificate (curl exit 60). The second worker paired and connected over HTTPS across containers by hostname and by direct IP. Pairing without the fixture CA failed with a self-signed certificate error; the same code worked with the CA. The integrated smoke did not rerun upgrade/rollback or purge, and does not establish Tailscale, x64, macOS, Windows, real-provider or packaged-desktop behavior.

## macOS and Windows

There is no server package for macOS or Windows. On those systems the desktop app runs only the local daemon and signs in through a browser to Clowdy Cloud or a self-hosted collaboration backend. Open Settings → Devices to inspect this computer and its backend enrollment. A headless Mac or Windows machine can run the same roles from a checkout of this repository with Bun, under a supervisor of your own (launchd, Task Scheduler or a service wrapper):

```sh
bun apps/daemon/src/main.ts                                          # the daemon role, which is also the execution machine
CLOWDY_BACKEND_DATA_DIR=<folder> bun apps/daemon/src/backend/main.ts  # the backend role
bun apps/daemon/src/backend/worker/cli.ts pair [--url=<url>] [--name='<name>']            # authorize and enable remote access
bun apps/daemon/src/backend/worker/cli.ts pair [--url=<url>] --code=<code> --name='<name>'  # pair the daemon with a backend
```

The daemon's data folder is `~/Library/Application Support/Clowdy/daemon` on macOS and `%LOCALAPPDATA%\Clowdy\daemon` on Windows (`CLOWDY_DATA_DIR` moves it). When running the backend role separately from source, give it a folder of its own beside it and a fixed `CLOWDY_BACKEND_PORT`. Do not start a second daemon or backend on folders already held by another running process: each role takes a lock on its folder, and the second one refuses to start. Back up with SQLite's `VACUUM INTO` (`sqlite3 clowdy.db "VACUUM INTO 'copy.db'"`, likewise for `backend.sqlite`) while the role runs. None of this has been run on macOS or Windows as a headless host.

Upgrade requires a matching SHA-256 via `--sha256` or an adjacent `<package>.sha256`.
Obtain it through a trusted channel. `--allow-unverified-package` accepts the risk
of an unverified package when no checksum is available; mismatches are always refused.
Packages are not signed; a replaced checksum and package cannot establish authenticity.

Both units use UMask=0077. The backend unit also has conservative systemd hardening and
can write only its data directory. ProtectHome=no preserves its access to binaries and TLS
files under home. Create a custom backend data directory before service startup; rerun
installation after changing its path to regenerate ReadWritePaths.

The daemon unit has no such hardening: terminals, agents and the Install buttons have the
rights of the account that runs the daemon, so `apt` works for root and `sudo` for an
account that has it. In a systemd user unit any of these settings takes that away, so remove
a drop-in with ReadWritePaths that an earlier version needed for projects outside home. Run
the daemon under an account whose rights you are ready to give to agents.
