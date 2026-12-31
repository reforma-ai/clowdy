# One-click developer tool installs: findings (checked 2026-12-31)

**Short answers**
- **Node.js LTS:** 26 "Lithium" is the latest LTS (26.15.1). 24 and 22 are also listed as LTS. The page does not say which are Active and which are Maintenance ([releases](https://nodejs.org/en/about/previous-releases), [download](https://nodejs.org/en/download)).
- **Temurin LTS:** 25 is the latest (25.0.5.1+2). 21, 17, 11 and 8 are still supported ([support](https://adoptium.net/support)).
- **`uv python install` and PATH:** by default it adds only `python3.N`, in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows). `--default` also adds `python` and `python3`. The docs still call that flag **experimental**; they do not use the word "preview" for it ([guide](https://docs.astral.sh/uv/guides/install-python/), [concepts](https://docs.astral.sh/uv/concepts/python-versions/), [storage](https://docs.astral.sh/uv/reference/storage/)). If the folder is not on PATH, run `uv python update-shell`.

Pages were read through a fetch tool that summarizes them, so check exact command strings against the source before shipping. I saw no page text aimed at AI agents. "Unconfirmed" means no official page I opened states it.

## Per tool

### Node.js + npm
| Item | Finding |
|---|---|
| User-level install | Official archive from `https://nodejs.org/dist/v26.15.1/`: `.tar.xz`/`.tar.gz` for darwin, linux and linux-x64-musl, `.zip` for Windows x64/arm64. Extract to a user folder and put `bin` on PATH (these steps are my construction; the download page's commands did not render). |
| Version managers | fnm: `--skip-shell`, `--install-dir`; default `$XDG_DATA_HOME/fnm`. nvm: `PROFILE=/dev/null bash -c 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh \| bash'`, in `~/.nvm`, not native Windows. |
| Packages | brew `node` (26) or `node@24` (keg-only). winget `OpenJS.NodeJS.LTS`. Debian `nodejs`, `npm`. Arch `nodejs`. Alpine `nodejs`, `nodejs-current`, `npm`. Fedora `nodejs24`, `nodejs26` (45 and later). openSUSE Tumbleweed `nodejs26`/`nodejs-default`, `npm26`/`npm-default`. |
| Checksums | `SHASUMS256.txt.asc`, PGP signed. |
| Traps | Node 26 needs glibc 2.34 on x64/arm64. Official musl is x64 only (musl 1.2.5, kernel 6.12 per BUILDING.md); arm64-musl is in unofficial builds. macOS 13.5 or later, and Intel macOS is "Experimental". The winget package is a machine-scope MSI. Debian trixie ships Node 20.19.2 (an EOL line) and npm 9.2.0. |

Sources: [SHASUMS 26](https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt), [SHASUMS 24](https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt), [verify](https://github.com/nodejs/node#verifying-binaries), [BUILDING](https://raw.githubusercontent.com/nodejs/node/main/BUILDING.md), [unofficial builds](https://unofficial-builds.nodejs.org/download/release/v26.15.1/), [fnm](https://raw.githubusercontent.com/Schniz/fnm/master/README.md), [nvm](https://raw.githubusercontent.com/nvm-sh/nvm/master/README.md), [winget manifest](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/o/OpenJS/NodeJS/LTS/26.15.1/OpenJS.NodeJS.LTS.installer.yaml), [brew](https://formulae.brew.sh/api/formula/node.json), [node@24](https://formulae.brew.sh/api/formula/node@24.json), [Debian](https://packages.debian.org/trixie/nodejs)

### Bun
| Item | Finding |
|---|---|
| Install | Unix: `curl -fsSL https://bun.com/install \| bash`. Windows: `powershell -c "irm bun.sh/install.ps1\|iex"`. |
| Location and profiles | `~/.bun/bin` (`BUN_INSTALL` overrides). The Unix script appends to fish, zsh or bash config and has **no opt-out flag**. It skips the edit if `bun` is already on PATH. For other shells it only prints the lines, so `SHELL=/bin/sh` should suppress edits (my inference from the script, untested). Windows edits the user PATH; opt out with `-NoPathUpdate`. |
| Packages | brew `oven-sh/bun/bun`. winget `Oven-sh.Bun`. Arch `bun`. openSUSE TW `bun`. Alpine edge x86_64: none found. |
| Checksums | `SHASUMS256.txt` and `.asc` on each release. I saw no verification step in the script. |
| Traps | Needs `unzip`. The script picks the musl build **only if `/etc/alpine-release` exists**, so other musl distros get the glibc build. glibc 2.17 or later; macOS 13 or later. |

Sources: [docs](https://bun.com/docs/installation), [install.sh](https://bun.com/install), [install.ps1](https://bun.com/install.ps1), [release](https://api.github.com/repos/oven-sh/bun/releases/latest)

### pnpm
| Item | Finding |
|---|---|
| Install | Unix: `curl -fsSL https://get.pnpm.io/install.sh \| env PNPM_NO_MODIFY_PATH=1 sh -`. Windows: `$env:PNPM_NO_MODIFY_PATH='1'; Invoke-WebRequest https://get.pnpm.io/install.ps1 -UseBasicParsing \| Invoke-Expression`. Drop the variable to let it edit PATH. |
| Location | `PNPM_HOME`: macOS `~/Library/pnpm`, Linux `~/.local/share/pnpm`, Windows `%LOCALAPPDATA%\pnpm`. `XDG_DATA_HOME` overrides. The executable is in `bin` (stated for Windows). |
| Packages | brew `pnpm`. winget `pnpm.pnpm`. Arch `pnpm`. Alpine `pnpm` (11.29.1). Fedora `pnpm`, `pnpm11`, `pnpm12`. |
| Checksums | For pnpm 12+, the scripts check the npm registry signature and SHA-512. The signature check is skipped without `openssl` or on PowerShell 5.1. |
| Traps | The no-modify option needs 12.16.0 or later. pnpm 12 standalone does not need Node. musl builds exist for x64 and arm64. The docs warn that Windows Defender may block the executable and recommend npm on Windows. |

Sources: [docs](https://pnpm.io/installation), [install.sh](https://get.pnpm.io/install.sh), [install.ps1](https://get.pnpm.io/install.ps1), [brew](https://formulae.brew.sh/api/formula/pnpm.json)

### uv
| Item | Finding |
|---|---|
| Install | Unix: `curl -LsSf https://astral.sh/uv/install.sh \| env UV_NO_MODIFY_PATH=1 sh`. Windows: `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 \| iex"`. |
| Location and profiles | `$XDG_BIN_HOME`, else `$XDG_DATA_HOME/../bin`, else `~/.local/bin`. `UV_INSTALL_DIR` overrides. It edits sh, bash, zsh and fish config unless `UV_NO_MODIFY_PATH` is set or the folder is already on PATH. `UV_UNMANAGED_INSTALL` also disables self-update. |
| Packages | brew `uv`. winget `astral-sh.uv`. Arch `uv`. Alpine `uv`. Fedora `uv`. openSUSE TW `python313-uv`, `python314-uv`. |
| Checksums | `sha256.sum` and per-archive `.sha256`. The shell script has hashes built in but skips the check if `sha256sum` is missing. |
| Traps | Static musl builds exist, and the script falls back to them when glibc is too old. |

Sources: [install](https://docs.astral.sh/uv/getting-started/installation/), [installer options](https://docs.astral.sh/uv/reference/installer/), [script](https://releases.astral.sh/installers/uv/latest/uv-installer.sh), [platforms](https://docs.astral.sh/uv/reference/policies/platforms/), [release](https://api.github.com/repos/astral-sh/uv/releases/latest)

### Python 3
| Item | Finding |
|---|---|
| Install | All platforms: `uv python install --default`. Windows alternative: `winget install 9NQ7512CXL7T -e --accept-package-agreements --disable-interactivity`, then `py install --configure -y`. |
| Location | uv: the folder above (`UV_PYTHON_BIN_DIR` overrides); on Windows it also registers in the registry (PEP 514). Python install manager: `%LocalAppData%\Python\bin`, per user. |
| Packages | brew `python@3.14` (unversioned `python3` sits in `libexec/bin`). Debian `python3` (3.13.5). Alpine `python3`. openSUSE `python3NN-base`. |
| Checksums | Verification of uv's Python downloads: unconfirmed. |
| Traps | uv does not overwrite executables it did not create without `--force`. uv's builds come from `python-build-standalone`, not python.org. Python on musl through uv: unconfirmed. |

Sources: [uv concepts](https://docs.astral.sh/uv/concepts/python-versions/), [Python on Windows](https://docs.python.org/3/using/windows.html), [brew](https://formulae.brew.sh/api/formula/python@3.14.json), [Debian](https://packages.debian.org/trixie/python3), [Alpine](https://pkgs.alpinelinux.org/packages?name=python3&branch=edge&arch=x86_64)

### ripgrep
| Item | Finding |
|---|---|
| Install | Release archive (16.0.0): darwin arm64/x64, linux gnu and musl (x64, arm64), Windows zip. Extract `rg` into a user folder. Windows: `winget install BurntSushi.ripgrep.MSVC` (portable zip). |
| Location and profiles | Your choice; nothing edits profiles with the archive. |
| Packages | `ripgrep` on brew, apt, dnf, pacman, zypper and apk (Alpine community). |
| Checksums | `.sha256` beside each asset. |
| Traps | RHEL-family needs EPEL. Debian trixie has 14.1.1. |

Sources: [README](https://raw.githubusercontent.com/BurntSushi/ripgrep/master/README.md), [release](https://api.github.com/repos/BurntSushi/ripgrep/releases/latest), [winget](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/b/BurntSushi/ripgrep/MSVC/16.0.0/BurntSushi.ripgrep.MSVC.installer.yaml)

### jq
| Item | Finding |
|---|---|
| Install | Single binary 1.8.2: `https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-{linux\|macos}-{amd64\|arm64}`, then `chmod +x`. Windows: `winget install jqlang.jq` (portable). |
| Location and profiles | Your choice; no profile edits with the binary. |
| Packages | `jq` on brew, apt, dnf, pacman, zypper and apk. |
| Checksums | `sha256sum.txt` and GPG signatures in the repository. |
| Traps | Whether the Linux binaries run on musl is unconfirmed (the page is silent). |

Sources: [download](https://jqlang.org/download/), [winget](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/j/jqlang/jq/1.8.2/jqlang.jq.installer.yaml)

### Java (Temurin JDK)
| Item | Finding |
|---|---|
| Install | Archive: `tar xzf` (Windows `Expand-Archive`). The API gives a link, checksum and signature: `https://api.adoptium.net/v3/assets/latest/25/hotspot?image_type=jdk&os=alpine-linux&architecture=aarch64` (change `os` and `architecture`; values other than these are unconfirmed). |
| Location and profiles | Your folder. Add `bin` (macOS `Contents/Home/bin`) to PATH; set `JAVA_HOME`. No profile edits. |
| Packages | brew `openjdk@25` or cask `temurin@25`. winget `EclipseAdoptium.Temurin.25.JDK`. Adoptium's own apt, dnf, zypper and apk repos: `temurin-25-jdk`. Distro: Arch `jdk25-openjdk`, Alpine `openjdk25-jdk`, Fedora `java-25-openjdk`, openSUSE `java-25-openjdk` (`-devel`), Debian `default-jdk` (that is 21). |
| Checksums | SHA-256 and `.sig`. |
| Traps | Unversioned brew `openjdk`, the `temurin` cask and Arch `jdk-openjdk` are all 27, not LTS. brew `openjdk` is keg-only, and the system wrappers need a `sudo ln -sfn`. The winget package is machine-scope. Alpine needs the `alpine-linux` build. |

Sources: [archives](https://adoptium.net/installation/archives/), [Linux repos](https://adoptium.net/installation/linux/), [API](https://api.adoptium.net/v3/assets/latest/25/hotspot?image_type=jdk&os=alpine-linux&architecture=aarch64), [brew openjdk](https://formulae.brew.sh/api/formula/openjdk.json), [temurin cask](https://formulae.brew.sh/api/cask/temurin.json), [temurin@25](https://formulae.brew.sh/api/cask/temurin@25.json), [winget](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/e/EclipseAdoptium/Temurin/25/JDK/25.0.5.102/EclipseAdoptium.Temurin.25.JDK.installer.yaml), [Arch](https://archlinux.org/packages/search/json/?q=openjdk)

### Go
| Item | Finding |
|---|---|
| Install | The official route is system-wide: `/usr/local/go` (Linux, sudo), PKG (macOS), MSI (Windows). User-level: extract `go1.27.5.<os>-<arch>.tar.gz` or `.zip` from `https://go.dev/dl/` into e.g. `~/.local/go`. The archives exist; a user-folder install is **not documented** on the pages I read. |
| Location and profiles | Add `<dir>/bin` and `$(go env GOPATH)/bin` (default `~/go/bin`) to PATH. Archives edit nothing. |
| Packages | brew `go`. winget `GoLang.Go` (machine-scope MSI). Debian `golang-go` (1.24). Arch `go`. Alpine `go`. Fedora `golang`. openSUSE `go`, `go1.27`. |
| Checksums | SHA-256 on the download page. Signatures unconfirmed. |
| Traps | Never extract over an old tree. musl behavior is unconfirmed. |

Sources: [install](https://go.dev/doc/install), [downloads](https://go.dev/dl/), [file list](https://go.dev/dl/?mode=json), [winget](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/g/GoLang/Go/1.27.5/GoLang.Go.installer.yaml)

### Rust (rustup)
| Item | Finding |
|---|---|
| Install | Unix: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh -s -- -y --no-modify-path --profile minimal`. Windows: download `https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe` and run it with `-y`. |
| Location and profiles | `~/.cargo/bin` or `%USERPROFILE%\.cargo\bin`. `CARGO_HOME`, `RUSTUP_HOME` override. It edits PATH unless `--no-modify-path`. |
| Packages | brew `rustup` (keg-only). winget `Rustlang.Rustup`. Debian 13 and Ubuntu 24.04 `rustup`. Arch, Alpine, openSUSE `rustup`. Fedora `rustup` (the rustup book says DNF ships only `rustup-init`). |
| Checksums | Append `.sha256` to the download URL. |
| Traps | musl is detected through `ldd`. The script fails on a `noexec` `/tmp`. Windows MSVC needs Visual Studio; rustup offers to install it, and Community has license limits for proprietary enterprise use. |

Sources: [other methods](https://rust-lang.github.io/rustup/installation/other.html), [paths](https://rust-lang.github.io/rustup/installation/index.html), [script](https://sh.rustup.rs), [MSVC](https://rust-lang.github.io/rustup/installation/windows-msvc.html), [Windows](https://rust-lang.github.io/rustup/installation/windows.html), [winget](https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/r/Rustlang/Rustup/1.29.3/Rustlang.Rustup.installer.yaml), [brew](https://formulae.brew.sh/api/formula/rustup.json)

### Docker
| Item | Finding |
|---|---|
| Linux rootless | `curl -fsSL https://get.docker.com/rootless \| sh` installs to `~/bin`. It needs `newuidmap`/`newgidmap` and 65,536 IDs in `/etc/subuid` and `/etc/subgid`. You may need `DOCKER_HOST=unix:///run/user/<UID>/docker.sock`. Start at boot with `sudo loginctl enable-linger`. |
| Linux system | `get.docker.com` script or distro packages, both with sudo. |
| Windows | `"Docker Desktop Installer.exe" install --user --quiet --accept-license`, to `%LOCALAPPDATA%\Programs\DockerDesktop`. First-time WSL 2 setup needs admin. |
| macOS | Desktop can run unprivileged, with CLI tools in `~/.docker/bin`. The command-line installer needs `sudo`. |
| Packages | brew cask `docker-desktop` (links into `/usr/local/bin`); formula `docker` is the CLI only. winget `Docker.DockerDesktop`, `Docker.DockerCLI`. Debian `docker.io` (26.1.5). Arch, openSUSE `docker`. Fedora `moby-engine`. Alpine `docker`, `docker-openrc`, `docker-rootless-extras`. |
| Checksums | The static binaries page mentions none. |
| Traps | The `docker` group is root-equivalent. Desktop needs a paid plan above 250 employees or $10M revenue, and for government. Ubuntu 24.04+ needs an AppArmor profile for the script-based rootless install; Arch and openSUSE may need sysctl or modules. Without systemd the daemon is started by hand. |

Sources: [rootless](https://docs.docker.com/engine/security/rootless/), [troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/), [tips](https://docs.docker.com/engine/security/rootless/tips/), [post-install](https://docs.docker.com/engine/install/linux-postinstall/), [Windows](https://docs.docker.com/desktop/setup/install/windows-install/), [macOS](https://docs.docker.com/desktop/setup/install/mac-install/), [macOS permissions](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/), [static binaries](https://docs.docker.com/engine/install/binaries/), [cask](https://formulae.brew.sh/api/cask/docker-desktop.json), [Alpine](https://pkgs.alpinelinux.org/packages?name=docker*&branch=edge&arch=x86_64)

## Recommendations

| Tool | macOS | Linux glibc | Linux musl | Windows |
|---|---|---|---|---|
| Node | official archive | official archive; check glibc is 2.34+ | x64: official musl archive; arm64: `apk` (root) | official zip |
| Bun | install.sh | install.sh (needs unzip) | Alpine: install.sh; other musl: the musl zip | install.ps1 |
| pnpm | install.sh | install.sh | install.sh | install.ps1, npm as fallback |
| uv | install.sh | install.sh | install.sh | install.ps1 |
| Python | `uv python install --default` | same | try uv, else `apk add python3` | `uv python install --default` |
| ripgrep, jq | release binary | release binary | rg musl archive; jq through `apk` | winget |
| Java | Temurin 25 archive | same | `alpine-linux` archive | archive (winget needs admin) |
| Go | archive in user folder | same | same, test first | zip in user folder |
| Rust | rustup | rustup | rustup | rustup-init `-y` |
| Docker | Desktop, after a license notice | rootless if prerequisites pass, else show sudo steps | `apk` (root) | Desktop `--user`, after a license notice |

The "without root" choices work the same for root and non-root users. A root user installs into root's own home.

**No sensible one-click, no-admin install**
- **Docker** on every platform. Linux needs root for prerequisites, Windows needs it once for WSL 2, and macOS has a license step and a manual or `sudo` install.
- **Rust with MSVC on Windows** as a complete compiler setup, because of the Visual Studio prerequisite. rustup itself installs per user as far as the pages show.

**Design advice (mine, not from the vendors)**
- Use the no-modify-PATH options and let the app own one PATH block. For Bun on Unix, handle the profile edit separately.
- After installing, check tools by absolute path. The running app and old terminals will not see a new PATH.
- Check glibc/musl and CPU before choosing an archive.

## Unconfirmed or not checked
- **Ubuntu package versions:** packages.ubuntu.com failed with an expired certificate. Ubuntu names follow Debian only by assumption.
- **Package names:**
  - Fedora: the npm package and the Java `-devel` package.
  - Arch: `npm` and `python`.
  - openSUSE: pnpm (nothing in the Tumbleweed oss x86_64 listing).
  - Debian: uv, pnpm and Bun.
  - openSUSE Leap, RHEL and aarch64 repositories were not checked.
- **winget:**
  - I did not read the manifest or user scope for Docker Desktop, Docker CLI or Python.
  - The Bun and pnpm manifests are zips with no scope; whether they install as portable is unconfirmed.
  - Portable packages go under `%LOCALAPPDATA%\Microsoft\WinGet\Packages\` ([settings](https://learn.microsoft.com/en-us/windows/package-manager/winget/settings)). The links folder that goes on PATH is unconfirmed.
- **npm global installs:** where `npm i -g` writes with a system Node, and whether it needs root, was not checked.
- **Compiler prerequisite:** whether Rust on Linux or macOS needs a system C compiler or linker was not checked. Test this on clean machines.
- **Windows Rust without MSVC:** an installer flag for choosing the GNU toolchain was not confirmed. The docs show `rustup set default-host x86_64-pc-windows-gnu`.
- **macOS:** whether the Temurin cask asks for a password, and Gatekeeper behavior for downloaded binaries, were not checked.
- **Nothing was run.** All commands are from documentation and install scripts, with no test installs.
