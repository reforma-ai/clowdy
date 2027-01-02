#!/usr/bin/env bash
# Installs Clowdy on macOS or the headless server (clowdy-server) on Linux from GitHub Releases:
#
#   curl -fsSL https://<site>/install.sh | bash
#   curl -fsSL https://<site>/install.sh | bash -s -- --channel dev  # Canary packages, Linux only
#
# On macOS, it downloads the signed app, verifies its SHA-512 checksum against latest-mac.yml, and moves
# Clowdy.app to /Applications (or ~/Applications). On Linux, it reads the stable release manifests, downloads the
# matching linux-x64 or linux-arm64 server package, verifies its SHA-256 checksum against
# server-manifest-<version>.json (or `<tarball>.sha256`), and runs its install.sh for the current account.
#
# Settings, all optional, as environment variables:
#   CLOWDY_VERSION       install this version instead of the latest
#   CLOWDY_INSTALL_DIR   macOS only: the folder to install Clowdy.app into
#   CLOWDY_NO_OPEN       macOS only: set to anything to not start Clowdy afterwards
#   CLOWDY_SERVER_ROLES  Linux only: roles passed via --roles to the server installer
#   CLOWDY_INSTALL_USER  Linux only: non-root account to create or reuse when running as root
#   CLOWDY_ALLOW_ROOT    Linux only: set to 1 to install as root without prompting
#   CLOWDY_REPO          the GitHub repository whose releases hold the builds, reforma-ai/clowdy unless set
#   CLOWDY_RELEASE_URL   the folder that holds the release manifest and archives (for tests)
#   CLOWDY_DEV_OTA_PUBLIC_KEY  Dev verification key; set in the published script
#
# Everything is in functions that run on the last line: a download cut short never runs half of the script.

set -euo pipefail

TMP_DIR=""
INSTALL_USER=""
CREATED_INSTALL_USER=0

say() {
    printf '%s\n' "$*"
}

fail() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

cleanup() {
    if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
}

install_macos() {
    local repo="$1"
    local arch=x64 base feed version entry zip expected actual app dir dest

    # A terminal that runs under Rosetta reports x86_64 on Apple silicon too.
    if [ "$(uname -m)" = "arm64" ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = "1" ]; then
        arch=arm64
    fi

    if [ -n "${CLOWDY_RELEASE_URL:-}" ]; then
        base="${CLOWDY_RELEASE_URL%/}"
    elif [ -n "${CLOWDY_VERSION:-}" ]; then
        base="https://github.com/$repo/releases/download/v${CLOWDY_VERSION#v}"
    else
        base="https://github.com/$repo/releases/latest/download"
    fi

    TMP_DIR="$(mktemp -d)"
    trap cleanup EXIT

    say "Looking for Clowdy for $arch"

    feed="$TMP_DIR/latest-mac.yml"
    curl -fsSL "$base/latest-mac.yml" -o "$feed" ||
        fail "Could not read $base/latest-mac.yml. Check the connection, and that the release exists and is public."

    version="$(awk '/^version:/ { print $2; exit }' "$feed")"

    # The files of the feed, each as `- url: <name>` and an indented `sha512: <base64>`; the one for this processor.
    entry="$(awk -v suffix="-$arch.zip" '
        /^ *- url:/ { url = $3; next }
        /^ +sha512:/ && url != "" && substr(url, length(url) - length(suffix) + 1) == suffix { print url " " $2; exit }
    ' "$feed")"

    [ -n "$entry" ] || fail "latest-mac.yml has no download for $arch."

    zip="${entry% *}"
    expected="${entry#* }"

    say "Downloading Clowdy ${version:-} ($zip)"
    curl -fL --progress-bar "$base/$zip" -o "$TMP_DIR/$zip" || fail "Could not download $base/$zip."

    actual="$(/usr/bin/openssl dgst -sha512 -binary "$TMP_DIR/$zip" | /usr/bin/base64 | tr -d '\n')"

    [ "$actual" = "$expected" ] || fail "$zip does not match the checksum in latest-mac.yml, so it was not installed."

    ditto -x -k "$TMP_DIR/$zip" "$TMP_DIR/unpacked" || fail "Could not unpack $zip."

    app="$TMP_DIR/unpacked/Clowdy.app"

    [ -d "$app" ] || fail "$zip holds no Clowdy.app."
    codesign --verify --deep --strict "$app" 2>/dev/null || fail "The signature of Clowdy.app does not verify."

    # Only a notarized build can update itself; any other asks for a download instead.
    if spctl --assess --type execute "$app" 2>/dev/null; then
        say "Signed and notarized by Apple"
    else
        say "Note: this build is not notarized, so it cannot update itself"
    fi

    dir="${CLOWDY_INSTALL_DIR:-}"

    if [ -z "$dir" ]; then
        if [ -w /Applications ]; then dir=/Applications; else dir="$HOME/Applications"; fi
    fi

    mkdir -p "$dir"
    dest="$dir/Clowdy.app"

    if [ -e "$dest" ] && pgrep -x Clowdy >/dev/null 2>&1; then
        fail "Clowdy is running. Quit it and run the installer again."
    fi

    # The new copy is complete before the old one goes.
    rm -rf "$dest.installing"
    ditto "$app" "$dest.installing"
    rm -rf "$dest"
    mv "$dest.installing" "$dest"

    say "Clowdy ${version:-} is installed in $dir"

    if [ -z "${CLOWDY_NO_OPEN:-}" ]; then open "$dest"; fi
}

server_release_version() {
    local version
    version="$(printf '%s' "$1" | grep -o '"version":[0-9][0-9]*' | head -n1 | cut -d: -f2 || true)"
    if [[ "$version" =~ ^[1-9][0-9]{0,15}$ ]] && [ "$version" -le 9007199254740991 ]; then
        printf '%s' "$version"
    fi
}

download_dev_server() {
    local repo="$1" arch="$2"
    command -v python3 >/dev/null 2>&1 || fail "Python 3 is required to install the Dev server."
    command -v openssl >/dev/null 2>&1 || fail "OpenSSL with Ed25519 verification is required to install the Dev server."
    [ -n "${CLOWDY_DEV_OTA_PUBLIC_KEY:-}" ] || fail "The Dev release verification key is unavailable."
    printf '%s\n' "$CLOWDY_DEV_OTA_PUBLIC_KEY" > "$TMP_DIR/dev-key.pem"

    python3 - "$repo" "$arch" "$TMP_DIR" <<'PY'
import base64
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

repo, arch, directory = sys.argv[1:]
work = Path(directory)
manifest_limit = 16 * 1024 * 1024
archive_limit = 1024 * 1024 * 1024

def download(url, path, size_limit):
    subprocess.run(
        ['curl', '-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '300',
         '--max-filesize', str(size_limit), '-o', str(path), url],
        check=True,
    )
    if path.stat().st_size > size_limit:
        raise ValueError('Release download exceeded its size limit')

def open_manifest(url):
    envelope_path = work / 'envelope.json'
    download(url, envelope_path, manifest_limit)
    envelope = json.loads(envelope_path.read_bytes())
    body = envelope['body']
    (work / 'body.json').write_bytes(body.encode('utf-8'))
    (work / 'signature').write_bytes(base64.b64decode(envelope['signature'], validate=True))
    verified = subprocess.run(
        ['openssl', 'pkeyutl', '-verify', '-rawin', '-pubin', '-inkey', str(work / 'dev-key.pem'),
         '-in', str(work / 'body.json'), '-sigfile', str(work / 'signature')],
        stdout=subprocess.DEVNULL,
    )
    if verified.returncode:
        raise ValueError('Invalid Dev release manifest signature')
    return json.loads(body)

try:
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repo):
        raise ValueError('Invalid release repository')
    releases = f'https://github.com/{repo}/releases/download'
    release = open_manifest(f'{releases}/server-dev/manifest.json')
    version, protocol = release['version'], release['protocol']
    if type(version) is not int or not 0 < version <= 9007199254740991 or type(protocol) is not int or protocol <= 0:
        raise ValueError('Invalid Dev release version or protocol')

    base = f'{releases}/server-dev-{version}'
    manifest = open_manifest(f'{base}/server-manifest-{version}.json')
    if type(manifest['version']) is not int or type(manifest['protocol']) is not int or (
        manifest['version'], manifest['protocol']
    ) != (version, protocol):
        raise ValueError('Dev server manifest does not match the announced release')

    archive = manifest['archives'][arch]
    name, size, digest = archive['name'], archive['size'], archive['sha256']
    if name != f'clowdy-server-{version}-linux-{arch}.tar.gz' or type(size) is not int or not 0 < size <= archive_limit:
        raise ValueError('Invalid Dev server archive name or size')
    if not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError('Invalid Dev server archive checksum')

    print(f'Downloading Clowdy Dev server {version} ({arch})', file=sys.stderr)
    path = work / name
    download(f'{base}/{name}', path, size)
    sha256 = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha256.update(chunk)
    if path.stat().st_size != size or sha256.hexdigest() != digest:
        raise ValueError('Dev server archive does not match its signed manifest')
    print(name)
except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as error:
    sys.exit(f'Error: {error}')
PY
}

validate_username() {
    local name="$1"
    [[ "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || fail "Invalid username: $name."
    [ "$name" != "root" ] || fail "CLOWDY_INSTALL_USER cannot be root (use CLOWDY_ALLOW_ROOT=1 instead)."
}

lookup_passwd() {
    local user="$1"
    if command -v getent >/dev/null 2>&1; then
        getent passwd "$user" 2>/dev/null || true
    else
        awk -F: -v u="$user" '$1 == u { print; exit }' /etc/passwd 2>/dev/null || true
    fi
}

home_owner_uid() {
    stat -L -c '%u' "$1" 2>/dev/null || stat -L -f '%u' "$1" 2>/dev/null || true
}

user_entry_usable() {
    local entry="$1"
    local _name _pass uid _gid _gecos home shell owner_uid
    IFS=: read -r _name _pass uid _gid _gecos home shell <<< "$entry"
    [[ "$uid" =~ ^[0-9]+$ ]] && [ "$uid" -gt 0 ] || return 1
    case "$home" in
        ''|'/'|'/nonexistent'|'/nonexistent/'*) return 1 ;;
        /*) [ -d "$home" ] || return 1 ;;
        *) return 1 ;;
    esac
    owner_uid="$(home_owner_uid "$home")"
    if [ -n "$owner_uid" ] && [ "$owner_uid" != "$uid" ]; then
        return 1
    fi
    case "$shell" in
        ''|nologin|*/nologin|false|*/false) return 1 ;;
    esac
    return 0
}

read_root_wrapper_user() {
    ROOT_WRAPPER_USER=""
    local root_home="${HOME:-/root}" wrapper raw entry _name _pass _uid _gid _gecos target_home _shell
    [ "$root_home" = "/" ] || root_home="${root_home%/}"
    wrapper="$root_home/.local/bin/clowdy-server"
    [ -f "$wrapper" ] && [ ! -L "$wrapper" ] || return 0
    grep -q '^# clowdy-root-wrapper$' "$wrapper" 2>/dev/null || return 0

    raw="$(awk -F= '/^TARGET_USER=/ { print $2; exit }' "$wrapper" 2>/dev/null || true)"
    raw="${raw#\'}"
    raw="${raw%\'}"
    if [[ "$raw" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$raw" != "root" ]; then
        entry="$(lookup_passwd "$raw")"
        if [ -n "$entry" ]; then
            IFS=: read -r _name _pass _uid _gid _gecos target_home _shell <<< "$entry"
            if [ -n "$target_home" ] && [ -e "$target_home/.local/share/clowdy/server/current" ]; then
                if user_entry_usable "$entry"; then
                    ROOT_WRAPPER_USER="$raw"
                    return 0
                fi
                fail "An existing Clowdy installation is present for user '$raw', but that account cannot run a Clowdy user session. Fix the account or remove its installation before reinstalling."
            fi
        fi
    fi

    # Stale wrapper left behind after the user uninstalled Clowdy from their own shell.
    rm -f "$wrapper"
}

has_tty() {
    local tty="${CLOWDY_TTY:-/dev/tty}"
    [ -e "$tty" ] && (exec <"$tty") 2>/dev/null
}

lookup_group() {
    local group="$1"
    if command -v getent >/dev/null 2>&1; then
        getent group "$group" 2>/dev/null || true
    else
        awk -F: -v g="$group" '$1 == g { print; exit }' /etc/group 2>/dev/null || true
    fi
}

prompt_yes_no() {
    local message="$1" default="$2" cancel_on_eof="${3:-1}" tty="${CLOWDY_TTY:-/dev/tty}" answer
    while true; do
        printf '%s' "$message" >&2
        if ! IFS= read -r answer; then
            printf '\n' >&2
            if [ "$cancel_on_eof" = "1" ]; then
                fail "Installation cancelled."
            fi
            return 1
        fi
        case "$answer" in
            '') [ "$default" = "y" ] && return 0 || return 1 ;;
            [yY]|[yY][eE][sS]) return 0 ;;
            [nN]|[nN][oO]) return 1 ;;
            *) printf 'Please answer y or n.\n' >&2 ;;
        esac
    done <"$tty"
}

resolve_linux_install_user() {
    INSTALL_USER=""
    local uid explicit_user allow_root target_user existing_root_server wrapped_user entry
    uid="$(id -u)"
    explicit_user="${CLOWDY_INSTALL_USER:-}"
    allow_root="${CLOWDY_ALLOW_ROOT:-}"

    local allow_root_enabled=0
    if [ -n "$allow_root" ] && [ "$allow_root" != "0" ] && [ "$allow_root" != "false" ]; then
        allow_root_enabled=1
    fi

    if [ -n "$explicit_user" ] && [ "$allow_root_enabled" = 1 ]; then
        fail "CLOWDY_INSTALL_USER and CLOWDY_ALLOW_ROOT cannot be used together."
    fi

    if [ "$uid" != "0" ]; then
        if [ -n "$explicit_user" ] && [ "$explicit_user" != "$(id -un)" ]; then
            fail "CLOWDY_INSTALL_USER requires running as root."
        fi
        return 0
    fi

    if [ -n "$explicit_user" ]; then
        validate_username "$explicit_user"
    fi

    existing_root_server="${CLOWDY_SERVER_DIR:-${HOME:-/root}/.local/share/clowdy/server}/current"
    if [ -e "$existing_root_server" ]; then
        if [ -n "$explicit_user" ]; then
            fail "An existing root installation is present. Run 'clowdy-server uninstall' as root before installing under '$explicit_user'."
        fi
        say "Existing root installation detected, continuing as root"
        return 0
    fi

    ROOT_WRAPPER_USER=""
    read_root_wrapper_user
    wrapped_user="$ROOT_WRAPPER_USER"
    if [ -n "$wrapped_user" ]; then
        if [ "$allow_root_enabled" = 1 ]; then
            fail "An existing Clowdy installation is present for user '$wrapped_user'. Run 'clowdy-server uninstall' before installing as root."
        fi
        if [ -n "$explicit_user" ] && [ "$explicit_user" != "$wrapped_user" ]; then
            fail "An existing Clowdy installation is present for user '$wrapped_user'. Run 'clowdy-server uninstall' before installing under '$explicit_user'."
        fi
        say "Existing installation for user '$wrapped_user' detected, continuing as '$wrapped_user'"
        INSTALL_USER="$wrapped_user"
        return 0
    fi

    if [ -n "$explicit_user" ]; then
        entry="$(lookup_passwd "$explicit_user")"
        if [ -n "$entry" ] && ! user_entry_usable "$entry"; then
            fail "User '$explicit_user' cannot run a Clowdy user session. Choose another CLOWDY_INSTALL_USER."
        fi
        INSTALL_USER="$explicit_user"
        return 0
    fi

    if [ "$allow_root_enabled" = 1 ]; then
        return 0
    fi

    target_user="clowdy"
    entry="$(lookup_passwd "$target_user")"

    if ! has_tty; then
        say "Warning: running as root without an interactive terminal. Continuing as root (set CLOWDY_INSTALL_USER=$target_user to install under a non-root user)."
        return 0
    fi

    say "Warning: running Clowdy as root gives agents full control of this host."
    if [ -n "$entry" ]; then
        if user_entry_usable "$entry"; then
            if prompt_yes_no "Install Clowdy under existing non-root user '$target_user' instead? [Y/n] " y; then
                INSTALL_USER="$target_user"
            else
                say "Continuing installation as root"
            fi
        else
            say "Note: user '$target_user' already exists as a system account. Set CLOWDY_INSTALL_USER=<name> to pick another username."
            if ! prompt_yes_no "Continue installing as root anyway? [y/N] " n; then
                fail "Installation cancelled. Re-run with CLOWDY_INSTALL_USER=<name>."
            fi
            say "Continuing installation as root"
        fi
    else
        if prompt_yes_no "Create a non-root user '$target_user' and install Clowdy under it? [Y/n] " y; then
            INSTALL_USER="$target_user"
        else
            say "Continuing installation as root"
        fi
    fi
}

linux_roles_include_daemon() {
    local roles="${CLOWDY_SERVER_ROLES:-daemon}"
    case ",${roles//[[:space:]]/,}," in
        *,daemon,*) return 0 ;;
        *) return 1 ;;
    esac
}

ensure_linux_host_dependencies() {
    local os_release="${CLOWDY_OS_RELEASE:-/etc/os-release}" distro=""
    if [ -r "$os_release" ]; then
        distro="$(awk -F= '$1 == "ID" { v = $2; gsub(/^["'\'']|["'\'']$/, "", v); print v; exit }' "$os_release" 2>/dev/null || true)"
    fi
    case "$distro" in
        debian|ubuntu) ;;
        *) return 0 ;;
    esac

    local missing=()
    if [ "$(dpkg-query -W -f='${db:Status-Status}' ca-certificates 2>/dev/null || true)" != "installed" ]; then
        missing+=(ca-certificates)
    fi
    if linux_roles_include_daemon; then
        command -v git >/dev/null 2>&1 || missing+=(git)
        command -v ssh >/dev/null 2>&1 || missing+=(openssh-client)
        command -v sudo >/dev/null 2>&1 || missing+=(sudo)
        if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
            missing+=(curl)
        fi
        if [ "$(dpkg-query -W -f='${db:Status-Status}' libatomic1 2>/dev/null || true)" != "installed" ]; then
            missing+=(libatomic1)
        fi
    fi
    [ "${#missing[@]}" -gt 0 ] || return 0

    say "Installing required host packages: ${missing[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get update </dev/null ||
        fail "Could not update APT package lists for required host packages: ${missing[*]}."
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove "${missing[@]}" </dev/null ||
        fail "Could not install required host packages: ${missing[*]}."
}

ensure_admin_path() {
    case ":$PATH:" in
        *:/usr/sbin:*) ;;
        *) PATH="$PATH:/usr/sbin" ;;
    esac
    case ":$PATH:" in
        *:/sbin:*) ;;
        *) PATH="$PATH:/sbin" ;;
    esac
    export PATH
}

grant_sudo_group() {
    local user="$1" group=""
    if [ -n "$(lookup_group sudo)" ]; then
        group=sudo
    elif [ -n "$(lookup_group wheel)" ]; then
        group=wheel
    else
        return 1
    fi
    if command -v usermod >/dev/null 2>&1; then
        usermod -aG "$group" "$user" >/dev/null 2>&1 || return 1
    elif command -v adduser >/dev/null 2>&1; then
        adduser "$user" "$group" >/dev/null 2>&1 || return 1
    else
        return 1
    fi
}

maybe_configure_sudo_password() {
    local user="$1" tty="${CLOWDY_TTY:-/dev/tty}"
    if ! grant_sudo_group "$user"; then
        return 0
    fi
    if has_tty && command -v passwd >/dev/null 2>&1; then
        say ""
        say "To install OS packages or a browser from Clowdy terminals with sudo, '$user' needs a password."
        if prompt_yes_no "Set a sudo password for '$user' now? [y/N] " n 0; then
            if [ -w "$tty" ] && [ -c "$tty" ]; then
                if passwd "$user" <"$tty" >"$tty" 2>&1; then
                    return 0
                fi
            else
                if passwd "$user" <"$tty"; then
                    return 0
                fi
            fi
            say "Note: password was not set. To enable sudo later, run: passwd $user"
            return 0
        fi
    fi
    say "To allow password-protected sudo in Clowdy terminals later, run: passwd $user"
}

ensure_linux_target_user() {
    local user="$1" shell="" home_base="${CLOWDY_HOME_BASE:-/home}"
    local _name _pass target_uid _gid _gecos target_home _shell owner_uid
    CREATED_INSTALL_USER=0
    TARGET_PASSWD_ENTRY="$(lookup_passwd "$user")"
    if [ -z "$TARGET_PASSWD_ENTRY" ]; then
        if [ -e "$home_base/$user" ]; then
            fail "Directory '$home_base/$user' already exists without a '$user' account. Remove or move it, or set CLOWDY_INSTALL_USER=<name>."
        fi
        if [ -x /bin/bash ]; then
            shell=/bin/bash
        else
            shell=/bin/sh
        fi
        say "Creating user '$user'"
        if command -v useradd >/dev/null 2>&1; then
            useradd -m -s "$shell" "$user" || fail "Could not create user '$user'."
        elif command -v adduser >/dev/null 2>&1; then
            adduser --disabled-password --gecos "" --shell "$shell" "$user" || fail "Could not create user '$user'."
        else
            fail "Could not create user '$user': neither useradd nor adduser is available."
        fi
        CREATED_INSTALL_USER=1
        TARGET_PASSWD_ENTRY="$(lookup_passwd "$user")"
    fi

    [ -n "$TARGET_PASSWD_ENTRY" ] || fail "User '$user' is not ready for a Clowdy user session."
    IFS=: read -r _name _pass target_uid _gid _gecos target_home _shell <<< "$TARGET_PASSWD_ENTRY"
    if [ -d "$target_home" ]; then
        owner_uid="$(home_owner_uid "$target_home")"
        if [ -n "$owner_uid" ] && [ "$owner_uid" != "$target_uid" ]; then
            fail "Home directory '$target_home' is owned by UID $owner_uid, not '$user' (UID $target_uid). Fix its ownership or choose another CLOWDY_INSTALL_USER."
        fi
    fi
    user_entry_usable "$TARGET_PASSWD_ENTRY" ||
        fail "User '$user' is not ready for a Clowdy user session."
}

install_root_cli_wrapper() {
    local user="$1" root_home="${HOME:-/root}" bin_dir wrapper tmp_wrapper quoted_user quoted_root_home quoted_wrapper
    [ "$root_home" = "/" ] || root_home="${root_home%/}"
    bin_dir="$root_home/.local/bin"
    wrapper="$bin_dir/clowdy-server"

    if [ -e "$wrapper" ] || [ -L "$wrapper" ]; then
        if [ ! -f "$wrapper" ] || [ -L "$wrapper" ] || ! grep -q '^# clowdy-root-wrapper$' "$wrapper" 2>/dev/null; then
            say "Note: $wrapper already exists and was not replaced."
            return 1
        fi
    fi

    quoted_user="$(printf '%q' "$user")"
    quoted_root_home="$(printf '%q' "$root_home")"
    quoted_wrapper="$(printf '%q' "$wrapper")"

    mkdir -p "$bin_dir"
    tmp_wrapper="$bin_dir/.clowdy-server.wrapper.$$"
    cat > "$tmp_wrapper" <<EOF
#!/usr/bin/env bash
# clowdy-root-wrapper
# Delegates root clowdy-server commands to the non-root Clowdy account.
set -euo pipefail

TARGET_USER=$quoted_user
ROOT_HOME=$quoted_root_home
WRAPPER_PATH=$quoted_wrapper

if [ "\$(id -u)" != "0" ]; then
    printf 'Error: %s must be run as root.\n' "\$0" >&2
    exit 1
fi

case ":\$PATH:" in
    *:/usr/sbin:*) ;;
    *) PATH="\$PATH:/usr/sbin" ;;
esac
case ":\$PATH:" in
    *:/sbin:*) ;;
    *) PATH="\$PATH:/sbin" ;;
esac
export PATH

if command -v getent >/dev/null 2>&1; then
    entry="\$(getent passwd "\$TARGET_USER" 2>/dev/null || true)"
else
    entry="\$(awk -F: -v u="\$TARGET_USER" '\$1 == u { print; exit }' /etc/passwd 2>/dev/null || true)"
fi

if [ -z "\$entry" ]; then
    printf "Error: Clowdy user '%s' does not exist.\n" "\$TARGET_USER" >&2
    exit 1
fi

IFS=: read -r _name _pass target_uid _gid _gecos target_home _shell <<< "\$entry"
if ! [[ "\$target_uid" =~ ^[0-9]+$ ]] || [ "\$target_uid" -le 0 ] || [ -z "\$target_home" ] || [ ! -d "\$target_home" ]; then
    printf "Error: Clowdy user '%s' is not valid.\n" "\$TARGET_USER" >&2
    exit 1
fi

target_bin="\$target_home/.local/bin/clowdy-server"
if [ ! -x "\$target_bin" ]; then
    printf "Error: clowdy-server is not installed for user '%s'.\n" "\$TARGET_USER" >&2
    exit 1
fi

check_inaccessible_root_path() {
    local arg="\$1" resolved
    [ -n "\$arg" ] || return 0
    case "\$arg" in
        /*) resolved="\$arg" ;;
        *) resolved="\${PWD:-}/\$arg" ;;
    esac
    case "\$resolved" in
        "\$ROOT_HOME"|"\$ROOT_HOME"/*)
            printf "Error: '%s' is inside %s, which user '%s' cannot read. Move it to a shared location (such as /tmp) and try again.\n" "\$arg" "\$ROOT_HOME" "\$TARGET_USER" >&2
            exit 1
            ;;
    esac
}

if [ "\${1:-}" = "upgrade" ]; then
    shift_seen=0
    expect_sha=0
    for arg in "\${@:2}"; do
        if [ "\$expect_sha" = 1 ]; then
            expect_sha=0
            continue
        fi
        case "\$arg" in
            --) shift_seen=1 ;;
            --sha256)
                if [ "\$shift_seen" = 0 ]; then
                    expect_sha=1
                else
                    check_inaccessible_root_path "\$arg"
                    break
                fi
                ;;
            --sha256=*)
                if [ "\$shift_seen" != 0 ]; then
                    check_inaccessible_root_path "\$arg"
                    break
                fi
                ;;
            -*) [ "\$shift_seen" = 0 ] || { check_inaccessible_root_path "\$arg"; break; } ;;
            *) check_inaccessible_root_path "\$arg"; break ;;
        esac
    done
fi

expect_ca=0
for arg in "\$@"; do
    if [ "\$expect_ca" = 1 ]; then
        check_inaccessible_root_path "\$arg"
        expect_ca=0
        continue
    fi
    case "\$arg" in
        --ca) expect_ca=1 ;;
        --ca=*) check_inaccessible_root_path "\${arg#--ca=}" ;;
    esac
done

case "\${PWD:-}" in
    "\$ROOT_HOME"|"\$ROOT_HOME"/*) cd "\$target_home" ;;
esac

runtime_dir="\${CLOWDY_SERVER_RUNTIME_BASE:-/run/user}/\$target_uid"
env_args=(
    "HOME=\$target_home"
    "USER=\$TARGET_USER"
    "LOGNAME=\$TARGET_USER"
    "PATH=\$target_home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
)
[ -z "\${TERM:-}" ] || env_args+=("TERM=\$TERM")
[ -z "\${LANG:-}" ] || env_args+=("LANG=\$LANG")
[ -z "\${LC_ALL:-}" ] || env_args+=("LC_ALL=\$LC_ALL")
[ ! -d "\$runtime_dir" ] || env_args+=("XDG_RUNTIME_DIR=\$runtime_dir")
[ ! -S "\$runtime_dir/bus" ] || env_args+=("DBUS_SESSION_BUS_ADDRESS=unix:path=\$runtime_dir/bus")

has_terminal() {
    local tty="\${CLOWDY_TTY:-/dev/tty}"
    [ -t 0 ] || [ -t 1 ] || [ -t 2 ] || { [ -e "\$tty" ] && (exec <"\$tty") 2>/dev/null; }
}

run_as_target() {
    local mode="\$1"
    shift
    local pty_args=()
    if command -v runuser >/dev/null 2>&1; then
        if has_terminal && runuser --help 2>&1 | grep -q -- '--pty'; then
            pty_args=(--pty)
        fi
        if [ "\$mode" = "exec" ]; then
            exec runuser \${pty_args[@]+"\${pty_args[@]}"} -u "\$TARGET_USER" -- env -i "\${env_args[@]}" "\$target_bin" "\$@"
        fi
        runuser \${pty_args[@]+"\${pty_args[@]}"} -u "\$TARGET_USER" -- env -i "\${env_args[@]}" "\$target_bin" "\$@"
    elif command -v su >/dev/null 2>&1; then
        if has_terminal && su --help 2>&1 | grep -q -- '--pty'; then
            pty_args=(--pty)
        fi
        if [ "\$mode" = "exec" ]; then
            exec env -u POSIXLY_CORRECT su \${pty_args[@]+"\${pty_args[@]}"} -s /bin/sh -c 'exec env -i "\$@"' "\$TARGET_USER" -- sh "\${env_args[@]}" "\$target_bin" "\$@"
        fi
        env -u POSIXLY_CORRECT su \${pty_args[@]+"\${pty_args[@]}"} -s /bin/sh -c 'exec env -i "\$@"' "\$TARGET_USER" -- sh "\${env_args[@]}" "\$target_bin" "\$@"
    else
        printf "Error: neither runuser nor su is available to switch to '%s'.\n" "\$TARGET_USER" >&2
        exit 1
    fi
}

if [ "\${1:-}" = "uninstall" ]; then
    status=0
    run_as_target call "\$@" || status=\$?
    if [ "\$status" -eq 0 ] && [ ! -e "\$target_bin" ]; then
        rm -f "\$WRAPPER_PATH"
    fi
    exit "\$status"
fi

run_as_target exec "\$@"
EOF
    chmod 700 "$tmp_wrapper"
    mv -f "$tmp_wrapper" "$wrapper"
}

run_server_installer_as_user() {
    local user="$1" package_dir="$2"
    shift 2

    ensure_admin_path
    ensure_linux_host_dependencies

    TARGET_PASSWD_ENTRY=""
    ensure_linux_target_user "$user"
    local _name _pass target_uid _gid _gecos target_home _shell
    IFS=: read -r _name _pass target_uid _gid _gecos target_home _shell <<< "$TARGET_PASSWD_ENTRY"

    local systemd_run_dir="${CLOWDY_SERVER_SYSTEMD_RUN_DIR:-/run/systemd/system}"
    local runtime_base="${CLOWDY_SERVER_RUNTIME_BASE:-/run/user}"
    local runtime_dir="$runtime_base/$target_uid"
    if [ "${CLOWDY_SERVER_NO_LINGER_BOOTSTRAP:-0}" = "0" ] && [ -d "$systemd_run_dir" ] && command -v loginctl >/dev/null 2>&1; then
        loginctl enable-linger "$user" >/dev/null 2>&1 || true
        local i=0
        while [ "$i" -lt 10 ]; do
            [ -S "$runtime_dir/bus" ] && break
            sleep 0.2 2>/dev/null || { sleep 1; i=$((i + 4)); }
            i=$((i + 1))
        done
    fi

    chmod 755 "$TMP_DIR" "$TMP_DIR/unpacked"
    chmod -R a+rX "$package_dir"

    local env_args=(
        "HOME=$target_home"
        "USER=$user"
        "LOGNAME=$user"
        "PATH=$target_home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    )
    [ -z "${TERM:-}" ] || env_args+=("TERM=$TERM")
    [ -z "${LANG:-}" ] || env_args+=("LANG=$LANG")
    [ -z "${LC_ALL:-}" ] || env_args+=("LC_ALL=$LC_ALL")
    [ ! -d "$runtime_dir" ] || env_args+=("XDG_RUNTIME_DIR=$runtime_dir")
    [ ! -S "$runtime_dir/bus" ] || env_args+=("DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime_dir/bus")
    [ -z "${CLOWDY_SERVER_NO_LINGER_BOOTSTRAP:-}" ] || env_args+=("CLOWDY_SERVER_NO_LINGER_BOOTSTRAP=$CLOWDY_SERVER_NO_LINGER_BOOTSTRAP")
    [ -z "${CLOWDY_SERVER_RUNTIME_BASE:-}" ] || env_args+=("CLOWDY_SERVER_RUNTIME_BASE=$CLOWDY_SERVER_RUNTIME_BASE")
    [ -z "${CLOWDY_SERVER_SYSTEMD_RUN_DIR:-}" ] || env_args+=("CLOWDY_SERVER_SYSTEMD_RUN_DIR=$CLOWDY_SERVER_SYSTEMD_RUN_DIR")

    local pty_args=() status=0
    if command -v runuser >/dev/null 2>&1; then
        if { [ -t 0 ] || [ -t 1 ] || [ -t 2 ] || has_tty; } && runuser --help 2>&1 | grep -q -- '--pty'; then
            pty_args=(--pty)
        fi
        (cd "$target_home" && runuser ${pty_args[@]+"${pty_args[@]}"} -u "$user" -- env -i "${env_args[@]}" "$package_dir/install.sh" "$@") || status=$?
    elif command -v su >/dev/null 2>&1; then
        if { [ -t 0 ] || [ -t 1 ] || [ -t 2 ] || has_tty; } && su --help 2>&1 | grep -q -- '--pty'; then
            pty_args=(--pty)
        fi
        (cd "$target_home" && env -u POSIXLY_CORRECT su ${pty_args[@]+"${pty_args[@]}"} -s /bin/sh -c 'exec env -i "$@"' "$user" -- sh "${env_args[@]}" "$package_dir/install.sh" "$@") || status=$?
    else
        fail "Could not switch to user '$user': neither runuser nor su is available."
    fi

    local wrapped=0
    if [ -x "$target_home/.local/bin/clowdy-server" ]; then
        if install_root_cli_wrapper "$user"; then
            wrapped=1
        fi
    fi

    if [ "$status" -ne 0 ]; then
        if [ "$wrapped" = 1 ]; then
            say "Note: you can inspect the service from here with ~/.local/bin/clowdy-server logs (it runs as '$user')."
        fi
        return "$status"
    fi

    say ""
    say "Clowdy server is installed for user '$user'."
    if [ "$wrapped" = 1 ]; then
        say "You can run ~/.local/bin/clowdy-server commands directly from here (they run as '$user'), or switch with:"
    else
        say "Switch to that user before running clowdy-server commands (such as pair or status):"
    fi
    say "  su - $user"
    if [ "$CREATED_INSTALL_USER" = 1 ] && linux_roles_include_daemon; then
        maybe_configure_sudo_password "$user"
    fi
}

install_linux() {
    local repo="$1" channel="$2"
    local arch base version tarball checksum server_manifest_file expected_sha
    local releases ota latest ota_version shell_version shell_tag

    command -v curl >/dev/null 2>&1 || fail "curl is required."
    command -v tar >/dev/null 2>&1 || fail "tar is required."
    command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required."

    case "$(uname -m)" in
        aarch64|arm64) arch=arm64 ;;
        x86_64|amd64) arch=x64 ;;
        *) fail "Unsupported Linux architecture: $(uname -m)." ;;
    esac

    resolve_linux_install_user

    if [ -n "$INSTALL_USER" ] && [ -d /tmp ]; then
        TMP_DIR="$(mktemp -d /tmp/clowdy-install.XXXXXX)"
    else
        TMP_DIR="$(mktemp -d)"
    fi
    trap cleanup EXIT

    if [ "$channel" = "dev" ]; then
        [ -z "${CLOWDY_VERSION:-}${CLOWDY_RELEASE_URL:-}" ] || fail "Dev installs use the current signed release."
        tarball="$(download_dev_server "$repo" "$arch")" || fail "Could not download a verified Dev server package."
        run_server_installer "$tarball" --fresh-only
        return
    fi

    if [ -n "${CLOWDY_RELEASE_URL:-}" ]; then
        base="${CLOWDY_RELEASE_URL%/}"
        version="${CLOWDY_VERSION:-}"
    elif [ -n "${CLOWDY_VERSION:-}" ]; then
        version="${CLOWDY_VERSION#v}"
        base="https://github.com/$repo/releases/download/server-$version"
    else
        releases="https://github.com/$repo/releases"
        ota="$(curl -fsSL "$releases/download/ota/manifest.json" 2>/dev/null | tr -d ' \n\r\t\\' || true)"
        latest="$(curl -fsSL "$releases/latest/download/manifest.json" 2>/dev/null | tr -d ' \n\r\t\\' || true)"
        ota_version="$(server_release_version "$ota")"
        shell_version="$(server_release_version "$latest")"
        shell_tag="$(printf '%s' "$latest" | grep -o '"minShell":"[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*"' | head -n1 | cut -d '"' -f4 || true)"
        if [ -n "$shell_tag" ] && [ "${shell_version:-0}" -gt "${ota_version:-0}" ]; then
            version="$shell_version"
            base="$releases/download/v$shell_tag"
        elif [ -n "$ota_version" ]; then
            version="$ota_version"
            base="$releases/download/server-$version"
        else
            fail "Could not find a server release. Check the connection, and that a server release exists."
        fi
    fi

    [ -n "$version" ] || fail "Set CLOWDY_VERSION when using CLOWDY_RELEASE_URL on Linux."

    tarball="clowdy-server-$version-linux-$arch.tar.gz"
    checksum="$tarball.sha256"
    server_manifest_file="server-manifest-$version.json"

    say "Downloading Clowdy server $version ($arch)"
    curl -fL --progress-bar "$base/$tarball" -o "$TMP_DIR/$tarball" || fail "Could not download $base/$tarball."

    if curl -fsSL "$base/$server_manifest_file" -o "$TMP_DIR/$server_manifest_file" 2>/dev/null; then
        expected_sha="$(tr -d ' \n\r\t\\' < "$TMP_DIR/$server_manifest_file" | sed -n "s/.*\"$arch\":{[^}]*\"sha256\":\"\([a-f0-9]\{64\}\)\".*/\1/p" | head -n1)"
        [ -n "$expected_sha" ] || fail "$server_manifest_file has no SHA-256 checksum for $arch."
        (cd "$TMP_DIR" && printf '%s  %s\n' "$expected_sha" "$tarball" | sha256sum -c - >/dev/null) ||
            fail "$tarball does not match its SHA-256 checksum, so it was not installed."
    elif curl -fsSL "$base/$checksum" -o "$TMP_DIR/$checksum" 2>/dev/null; then
        (cd "$TMP_DIR" && sha256sum -c "$checksum" >/dev/null) ||
            fail "$tarball does not match its SHA-256 checksum, so it was not installed."
    else
        fail "Could not read $base/$server_manifest_file or $base/$checksum."
    fi

    run_server_installer "$tarball"
}

run_server_installer() {
    local tarball="$1" package package_dir=''
    shift
    mkdir -p "$TMP_DIR/unpacked"
    tar -xzf "$TMP_DIR/$tarball" -C "$TMP_DIR/unpacked" || fail "Could not unpack $tarball."

    for package in "$TMP_DIR/unpacked"/*; do
        [ -z "$package_dir" ] || fail "$tarball holds more than one package."
        package_dir="$package"
    done
    [ -f "$package_dir/install.sh" ] || fail "$tarball holds no install.sh."

    if [ -n "${CLOWDY_SERVER_ROLES:-}" ]; then
        set -- "$@" --roles "$CLOWDY_SERVER_ROLES"
    fi

    if [ -n "$INSTALL_USER" ]; then
        run_server_installer_as_user "$INSTALL_USER" "$package_dir" "$@"
    else
        "$package_dir/install.sh" "$@"
    fi
}

main() {
    local repo="${CLOWDY_REPO:-reforma-ai/clowdy}"
    local channel="${CLOWDY_INSTALL_CHANNEL:-stable}"

    if [ "$#" -ne 0 ]; then
        [ "$#" -eq 2 ] && [ "$1" = "--channel" ] || fail "Usage: install.sh [--channel stable|dev]"
        channel="$2"
    fi
    case "$channel" in stable|dev) ;; *) fail "Unknown release channel: $channel." ;; esac

    case "$(uname -s)" in
        Darwin)
            [ "$channel" = "stable" ] || fail "The Dev installer is for Linux servers."
            install_macos "$repo"
            ;;
        Linux) install_linux "$repo" "$channel" ;;
        *) fail "Unsupported operating system: $(uname -s). On Windows, run install.ps1 in PowerShell." ;;
    esac
}

if [ -z "${CLOWDY_INSTALL_SOURCE_ONLY:-}" ]; then main "$@"; fi
