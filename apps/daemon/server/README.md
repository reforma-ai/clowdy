# Clowdy server for Linux

The Clowdy daemon as a per-user service on a Linux host you control. It keeps your chats, tasks, agents and terminals running when your laptop is closed. The desktop app reaches it through an SSH tunnel; the daemon listens on `127.0.0.1` by default. An optional direct listener can also bind a trusted network address.

Everything here installs for one account, without root. The package is a tarball with the daemon, the Bun it runs on, ripgrep, the system skills, an installer and the `clowdy-server` command.

## What the host needs

- Linux with glibc and a systemd user manager: Ubuntu 22.04+ or Debian 12+ on x64 or arm64. Musl distributions (Alpine) and hosts without systemd are not tested; `clowdy-server run` starts the daemon in the foreground there, under whatever supervisor you have.
- `tar`, `git` and coreutils. Agents (`claude`, `codex` and the rest) are installed, updated and signed in from the app's Providers page, on this host and as the same account (see Agents on the server); you can also install them yourself. The service looks for them in `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.npm-global/bin` and the system folders.
- Lingering for the account, so the service survives logout. The installer tries `loginctl enable-linger` itself and, if the host refuses, prints the exact command for someone with root.

## Install

From a checkout of this repository, with key or agent login to the host (no password prompts):

```sh
./clowdy server install me@build-host
./clowdy server install me@build-host --port 2200 --identity ~/.ssh/id_ed25519
```

It asks the host for its architecture, builds the matching package, copies it over `scp`, and runs the installer there. The host key must already be in your `known_hosts`, because the login is in batch mode and ssh cannot ask. Trust a new host first: run `ssh me@build-host` once and check the fingerprint it shows against the host's own, or pass `--ssh-option StrictHostKeyChecking=accept-new`, which records the key at the first connection without asking. Both are trust on first use: whoever answers at that moment is the host you trust from then on, so accept-new suits a throwaway host or a network you trust. A key that later changes is refused with a warning, and accept-new does not override that. Run it again with another `--version`, or `--tarball <file> --version <v>` for a package you built earlier, and it upgrades.

By hand, copy a matching server package to the host, then unpack and install it. A package can be built on another machine with `./clowdy server build [linux-x64|linux-arm64]` (written to `apps/daemon/dist/server`); the host does not need a checkout:

```sh
tar -xzf clowdy-server-<version>-linux-<arch>.tar.gz
./clowdy-server-<version>-linux-<arch>/install.sh
```

The installer puts the `clowdy-server` command in `~/.local/bin`. If that folder is not on the `PATH` of the shell that ran the installer, it says so: open a new login (the default `~/.profile` adds the folder once it exists), or run `~/.local/bin/clowdy-server status`.

The installer is idempotent. It copies the release to `~/.local/share/clowdy/server/releases/<version>/`, points `current` at it, links `~/.local/bin/clowdy-server`, writes `~/.config/systemd/user/clowdy-daemon.service`, starts the service, and waits until the daemon answers `/v1/health`.

## Commands

| Command | What it does |
| --- | --- |
| `clowdy-server status` | The service state, and what the running daemon answers: process, port, protocol, version, active runs. Exit code 0 when the daemon is healthy. It never prints the token. |
| `clowdy-server start`, `stop`, `restart` | Control the systemd service. `stop` and `restart` warn when runs are active, because they are interrupted. |
| `clowdy-server logs [-f] [-n <lines>]` | The daemon's output, from `journalctl --user -u clowdy-daemon`. |
| `clowdy-server run` | The daemon in the foreground, with the environment the unit gives it. Refuses while the service runs. |
| `clowdy-server upgrade <tarball> [--force]` | Install a newer package beside this one and switch to it. See below. |
| `clowdy-server rollback [--restore-backup] [--force]` | Switch to the previous release. |
| `clowdy-server backup [<file>]` | A consistent copy of the database (`VACUUM INTO`), while the daemon runs. |
| `clowdy-server uninstall [--purge]` | Remove the service and the releases. |
| `clowdy-server --version`, `help` | The version of this package; the command list. |

Exit codes: 0 done, 1 failed, 2 usage, 3 refused because runs are active, 4 the new version did not start and the old one was put back, 5 the old version did not start either.

## Upgrade and roll back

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

`clowdy-server rollback` switches to the previous release and restarts. A newer release may have migrated the database in a way the older one cannot read; `rollback --restore-backup` puts back the copy taken before the last upgrade (what is in the database now is saved first as `before-rollback-*.db`), and loses the changes made since the upgrade. A plain `rollback` keeps the record of that copy, so when the release it went back to cannot open the database, running `rollback --restore-backup` next puts the copy back under that release without switching again.

`install --fresh-only` refuses an existing installation or retained data. `install --update-only` requires an existing installation, compares numeric versions under the installer lock, refuses an unknown or newer installed version, and leaves an equal version unchanged. Ordinary reinstall of the same version is also a no-op.

If the last health check refuses, the existing release and service stay in place and the backup is retained.

`install`, `upgrade`, `rollback` and `uninstall` take a lock on the installation (`flock` on `server/.lock`, held for as long as the command runs), so a second one at the same time is refused instead of racing the first. A command that was killed can leave half-unpacked folders behind.

## Settings

The unit is rewritten at every install and upgrade, so keep your own settings in `~/.config/clowdy/server.env` (mode 0600, created by the installer), one `KEY=value` per line, read at every start. Examples: `CLOWDY_ENGINE=claude`, `CLOWDY_DATA_DIR=/srv/clowdy/data`, `PATH=...`, an API key an agent needs. The variables are the daemon's (see `apps/daemon/AGENTS.md`, Environment). Restart the service after a change.

## Agents on the server

With the app connected to this host (Settings > Environments), Settings > Providers lists the agents found on the host and works on them there: Install, Update and Sign in run on the host, as the account that runs the service. What the host needs for each button:

| Button | What it runs | What the host needs |
| --- | --- | --- |
| Install, a copy Clowdy makes (Codex, Kimi Code, Copilot, OpenCode, Pi) | `npm install` into `<data>/provider-clients/<id>`, with the install scripts off | Node.js and npm from you (`~/.local/bin` or the system `PATH`; Kimi Code and Pi need 22.19 or newer), or from the **Install Node.js** button of the page, which puts a private copy of the newest LTS from nodejs.org in `<data>/node/<version>`: no root, nothing system-wide, your own Node.js stays first wherever it works. Download over https, SHA-256 checked against nodejs.org's `SHASUMS256.txt` (which is not verified with its GPG signature), at most 100 MB, the archive listing checked before it is unpacked. On arm64 and x64 Linux that Node.js needs `libatomic.so.1`: on Debian and Ubuntu `sudo apt install libatomic1`, which a bare image lacks and the card says so when it fails |
| Install, the vendor's script (Claude Code, Grok, Antigravity, Hermes) | the script of the vendor, fetched by the daemon over https and run by `bash` | `bash`; Claude Code's script also `curl` or `wget` (its own message says so when neither is there); Hermes needs the `libatomic1` package (Debian and Ubuntu: `sudo apt install libatomic1`, which a bare host lacks and the script cannot add without a password) |
| Update | the CLI's own updater (`claude update`, `codex update`, `grok update`, `agy update`, `cursor-agent update`), or a newer npm copy for the ones Clowdy made | what the CLI's updater needs, such as npm for a Codex that npm installed |
| Sign in | the vendor's login on the host; the app shows its link and code, and you finish it in the browser of the Mac | see below |

The browser is on the Mac, never on the host, so a login that sends the browser back to `localhost` cannot finish there. The daemon uses the device-code login where the vendor has one:

| Agent | On a server |
| --- | --- |
| Codex | `codex login --device-auth`: a link and a code. The ChatGPT account or workspace must allow device-code sign-in |
| Kimi Code, Copilot, Grok, Hermes | their own device-code login (`kimi login`, `copilot login --device-code`, `grok login --device-auth`, `hermes auth add nous --type oauth --no-browser`): a link and a code |
| Cursor | `cursor-agent login`: a link; the program waits for the answer, and nothing is entered |
| Claude Code, Antigravity | the login (`claude auth login --claudeai`, `agy acp --login`) prints a link and waits on its standard input for the code the page shows: the card shows the link and a box, and what you paste goes to the program on the host and nowhere else (it is never logged or shown again) |
| Pi, OpenCode | a login only a terminal runs (Pi's `/login` menu; `opencode auth login` picks an integration and a method, and OpenAI has a method named `chatgpt-headless`): the card has **Sign in in terminal**, which opens a terminal on this host, in the personal space, with the command already typed and run, so you never need an ssh connection of your own. The terminal ends when the login does and the card reads the sign-in again |

An agent that has an API key variable can also use it: put it in `~/.config/clowdy/server.env` (see Settings below) and restart the service.

## Direct connections on a trusted network

Direct access is optional. Set up and administer Tailscale, OpenVPN or another trusted network yourself. The daemon does not detect a VPN or encrypt this connection: HTTP and WebSocket traffic, including the bearer token, is plaintext. Anyone with the token has full daemon access, including terminals and files. Restrict the network and firewall to trusted clients; do not bind a public interface.

After installing the package on the host, find the host's IP address on that network and use a fixed unused port. For example, replace the address and port below with your own:

```sh
clowdy-server direct-enable 100.100.100.100 49152
clowdy-server restart
clowdy-server token-show
```

The command creates a random token in `~/.config/clowdy/server.env` (mode 0600), or keeps an existing valid token. It refuses a malformed existing token; use `clowdy-server token-rotate` to replace it. `token-show` intentionally prints the secret: copy it securely to the desktop and keep it out of logs and shared terminals. The direct address is `http://<IP>:<port>` (put IPv6 addresses in brackets, as in `http://[fd00::1]:49152`); authenticated HTTP requests use `Authorization: Bearer <token>`. Terminal WebSockets use the existing Clowdy token subprotocol. The Host header must name the configured IP or a loopback host; a local desktop splice can use its own loopback port. The normal loopback endpoint and SSH tunnel remain available with the same token.

To revoke a token, run `clowdy-server token-rotate`, then `clowdy-server restart` and securely copy the new token with `clowdy-server token-show`. Existing connections close at restart. To disable direct access, run `clowdy-server direct-disable` and restart. The old token remains for loopback until rotated. These settings commands do not restart the daemon themselves; a restart interrupts active work.

If restart fails, check `clowdy-server logs`: the IP must be assigned to this host and the port must be free. Disable direct access and restart to restore loopback-only operation. With `clowdy-server run`, stop and restart the foreground process instead. The daemon refuses incomplete settings, wildcard addresses, invalid ports and missing or malformed tokens. Direct health requires the token too.

## Where things are

| Path | What |
| --- | --- |
| `~/.local/share/clowdy/server/releases/<version>/` | One unpacked package each |
| `~/.local/share/clowdy/server/current` | The release the service runs |
| `~/.local/share/clowdy/server/state` | The previous release, and the last upgrade's database copy with the release it was taken under, for `rollback` |
| `~/.local/share/clowdy/server/.lock` | The lock of the commands above |
| `~/.local/share/clowdy/daemon/` | The daemon's data: `clowdy.db`, `daemon.json` (port and token, 0600), `backups/` |
| `~/.config/systemd/user/clowdy-daemon.service` | The unit |
| `~/.config/clowdy/server.env` | Your settings |

## What it exposes

The daemon binds `127.0.0.1` on a random port at every start. By default no other listener is enabled. The access token is generated at every start unless configured, and lives in `daemon.json`, readable by the account only. The unit also runs `clowdy-server prepare-data` before every start, which closes the data folder to everyone else (mode 0700), wherever `CLOWDY_DATA_DIR` in the settings file puts it (never the home folder or `/`). The desktop reads the port and token over the same SSH login that carries the tunnel. The control script talks to `/v1/health`, which needs no token, and does not read the token at all.

The service runs in the account's cgroup: stopping or restarting it ends its agents and terminals too. That matches what a daemon restart means anyway, since runs are interrupted and terminals closed.

## Uninstall

`clowdy-server uninstall` stops and disables the service (and warns when that interrupts runs) and deletes the unit, the link and the releases. It removes the server folder only when it holds a `releases` folder or a `current` link, and refuses one that holds your home folder or, without `--purge`, the data folder. The data folder, the settings file and your projects stay, so installing again picks them up. `uninstall --purge` also deletes the data folder and the settings file; it asks you to type `purge`, or takes `--yes` when there is no terminal. Lingering is left as it is: `loginctl disable-linger <user>` switches it off.

## Build and release

`bun apps/daemon/scripts/server-bundle.ts <outdir> <version> <linux-x64|linux-arm64>` writes `clowdy-server-<version>-linux-<arch>.tar.gz` and its `.sha256` (`sha256sum -c` format). It downloads the pinned Bun and ripgrep once, checks them against the hashes in `apps/desktop/scripts/bun-runtime.ts` and `ripgrep.ts`, and reuses `apps/desktop/runtime/<target>`. The x64 package carries Bun's baseline build, which runs on CPUs without AVX2. Publishing the tarballs in the release workflow is not done yet.

The files of the package:

| File | What |
| --- | --- |
| `clowdy-server.sh` | The control script, shipped as `bin/clowdy-server` (POSIX `sh`) |
| `install.sh` | Calls `bin/clowdy-server install` |
| `ctl.ts` | The helper the script runs with the bundled Bun, shipped as `lib/ctl.js`: unit text, health, backup |
| `unit.ts` | The systemd unit as text, with the escaping systemd needs |
| `test-host/` | A Docker host with systemd and sshd for trying all of this, see `test-host/host.sh` |

Tests: `bun test server` in `apps/daemon`.
