# Installing Clowdy

Clowdy runs as a desktop app on macOS and Windows, and as a headless Linux server (`clowdy-server`) for running agents remotely.

## macOS

Run in a terminal:

```sh
curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash
```

The script downloads the latest release and checks its SHA-256 checksum. You can also install from a disk image on [GitHub Releases](https://github.com/reforma-ai/clowdy/releases/latest):

- [Apple silicon (arm64)](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-arm64.dmg)
- [Intel (x64)](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-x64.dmg)

## Windows

Run in PowerShell:

```powershell
irm https://reforma-ai.github.io/clowdy/install.ps1 | iex
```

Or download [Clowdy-Setup.exe](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-Setup.exe) from [GitHub Releases](https://github.com/reforma-ai/clowdy/releases/latest).

Once Clowdy opens on macOS or Windows, install or sign in to a supported coding agent in **Settings → Providers**, add a Space with your project folders, and start a chat.

## Linux

On Linux, Clowdy runs `clowdy-daemon` as a per-user `systemd` service under your own account.

Install it as a regular user with `sudo` rights instead of `root`. Agents run with the rights of that account, so under `root` they get full control of the host. If you run the direct Linux installer as `root` in an interactive terminal on a fresh host, it offers to create a non-root `clowdy` user automatically (press Enter to accept, or `n` to continue as `root`), adds it to the `sudo` (or `wheel`) group with a locked password (offering an optional prompt to set a `sudo` password), and installs a wrapper at `/root/.local/bin/clowdy-server` so subsequent `~/.local/bin/clowdy-server` commands from the same `root` shell run as `clowdy`. In non-interactive scripts, set `CLOWDY_INSTALL_USER=clowdy` to install under a non-root user or `CLOWDY_ALLOW_ROOT=1` to install as `root` without prompting. See the [Linux server administration guide](./apps/daemon/server/README.md#user-account-and-sudo) for configuring `sudo` privileges.

### Requirements

- Ubuntu 22.04+ or Debian 12+ (`x64` or `arm64`, glibc and a `systemd` user manager)
- `tar`, coreutils, and `flock` from `util-linux` on the host. The direct download also needs `curl` and a working HTTPS trust store.
- User lingering so the service keeps running after SSH logout (`install.sh` runs `loginctl enable-linger` automatically)

On Ubuntu and Debian, the installer uses APT to add missing runtime packages when run as root or when passwordless `sudo` permits it. If this step fails, have an administrator run the package command shown by the installer, then retry under your own account.

### Option 1: Install over SSH from Clowdy

If you can reach the host over SSH with key-based authentication:

1. In Clowdy on macOS or Windows, open **Settings → Connections**.
2. Click **Connect device → SSH connection** (or **SSH**) and enter the host, username, and SSH key.
3. Click **Connect**, verify the host key fingerprint, and trust the host.
4. When Clowdy reports the server isn't installed yet, click **Install server**.

Clowdy copies the matching Linux package, verifies its checksum, installs `~/.local/bin/clowdy-server`, and starts `clowdy-daemon.service`.

### Option 2: Install directly on the Linux host

Run on the Linux machine to download the latest server release and start `clowdy-daemon.service`:

```sh
curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash
```

Verify the service is healthy:

```sh
~/.local/bin/clowdy-server status
```

To connect the machine to Clowdy without opening an SSH port:

- **Pair from Clowdy:** open **Settings → Cloud & Devices → Connect device**, select **Linux server**, and run the generated pairing command on the host.
- **Authorize from the host:** run `~/.local/bin/clowdy-server remote` and open the printed link in a browser to authorize the server. With account-wide trust enabled, use the printed `machine client-trust` command to confirm your first client on that host. Later clients can be confirmed from an already trusted client.

### Option 3: Install from a repository checkout

From a local clone of this repository:

```sh
./clowdy server install me@build-host
```

To build the tarball without pushing it over SSH, run `./clowdy server build [linux-x64|linux-arm64]`. Packages are written to `apps/daemon/dist/server`.

For server roles (`daemon`, `backend`), upgrades, rollbacks, TLS configuration, and uninstall/purge commands, see the [Linux server administration guide](./apps/daemon/server/README.md).

## Build from source

Prerequisites: [Bun](https://bun.sh) 1.4+, Node.js 22.12+, Git, and a signed-in coding agent CLI.

```sh
bun install
./clowdy dev        # or `bun run clowdy dev` on Windows
```

To build an unpacked desktop bundle into `apps/desktop/release/`, run `./clowdy build` (or `bun run clowdy build` on Windows). See [DEVELOPING.md](./DEVELOPING.md) for workspace layout and tests.
