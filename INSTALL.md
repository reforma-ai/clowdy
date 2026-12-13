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

On Linux, Clowdy runs `clowdy-daemon` as a per-user `systemd` service under your own account (no root required).

### Requirements

- Ubuntu 22.04+ or Debian 12+ (`x64` or `arm64`, glibc and a `systemd` user manager)
- `curl`, `tar`, and `git`
- User lingering so the service keeps running after SSH logout (`install.sh` runs `loginctl enable-linger` automatically)

### Option 1: Install over SSH from Clowdy

If you can reach the host over SSH with key-based authentication:

1. In Clowdy on macOS or Windows, open **Settings → Machines**.
2. Click **Connect machine → SSH connection** (or **SSH**) and enter the host, username, and SSH key.
3. Click **Connect**, verify the host key fingerprint, and trust the host.
4. When Clowdy reports the server isn't installed yet, click **Install server**.

Clowdy copies the matching Linux package, verifies its checksum, installs `~/.local/bin/clowdy-server`, and starts `clowdy-daemon.service`.

### Option 2: Install directly on the Linux host

Run on the Linux machine to download the latest release package and start `clowdy-daemon.service`:

```sh
v=$(curl -fsSL https://github.com/reforma-ai/clowdy/releases/download/ota/manifest.json | sed -n 's/.*\\"version\\":\([0-9]*\),\\"minShell\\".*/\1/p') && \
arch=$(case $(uname -m) in aarch64|arm64) echo arm64;; *) echo x64;; esac) && \
d=$(mktemp -d) && \
curl -fsSL "https://github.com/reforma-ai/clowdy/releases/download/server-$v/clowdy-server-$v-linux-$arch.tar.gz" | tar -xz -C "$d" && \
"$d"/clowdy-server-*/install.sh && \
rm -rf "$d"
```

Verify the service is healthy:

```sh
~/.local/bin/clowdy-server status
```

To connect the machine to Clowdy without opening an SSH port, use one of these two methods:

- **Authorize on the host:** run `~/.local/bin/clowdy-server remote`, open the printed link in a browser to enter the verification code, and enter the resulting `XXXX-XXXX` code under **Settings → Machines → Connect machine → Pairing code** in Clowdy.
- **Pair directly from Clowdy:** open **Connect to another machine → Where do I get this code? → Linux**, click **Or connect directly without a code**, and run the generated `~/.local/bin/clowdy-server machine pair ...` command on the host.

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
