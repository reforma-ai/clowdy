#!/bin/sh
# clowdy-server: install, run and upgrade the Clowdy daemon on a Linux host, as the account that owns the work.
# The Bun that ships beside this script does the JSON, HTTP and SQLite work (lib/ctl.js).
#
# Layout (CLOWDY_SERVER_DIR, default ~/.local/share/clowdy/server):
#   releases/<version>/   one unpacked package each (bun/, daemon/, system-skills/, rg, lib/, bin/, VERSION)
#   current               link to the release the service runs; an upgrade swaps it in one step
#   state                 previous=<version>, and the database copies of the last upgrade with the release each was taken under, for
#                         `rollback`: backup=<file> and backup_from=<version> (the daemon's), backend_backup=<file>, backend_backup_from=<version>
#                         and backend_schema=<n> (the backend's, and the schema version its database had then)
#   roles                 the roles this host runs: `daemon` (agents, and the machine connection to paired backends), `backend` (the
#                         collaboration backend), or both; `daemon` when the file is missing
# The daemon keeps its data where it always does (~/.local/share/clowdy/daemon, or CLOWDY_DATA_DIR): this script never touches it except for
# `backup`, `upgrade` (a backup first), `rollback --restore-backup` and `uninstall --purge`. The backend keeps its own, never the daemon's
# (~/.local/share/clowdy/backend, or CLOWDY_BACKEND_DATA_DIR in its settings file), touched the same way, and by a failed upgrade that has to
# put its copy back. A database is replaced only while its service is stopped, and only after what it holds was copied aside.
#
# Written for POSIX sh (dash, busybox ash, bash); `local` is the one extension, which all three have.
set -eu
umask 077

PROG=clowdy-server
UNIT=clowdy-daemon.service
BACKEND_UNIT=clowdy-backend.service
AUTO_UPDATE_SERVICE=clowdy-server-update.service
AUTO_UPDATE_TIMER=clowdy-server-update.timer

EXIT_ACTIVE_RUNS=3
EXIT_ROLLED_BACK=4
EXIT_ROLLBACK_FAILED=5
EXIT_HOST_DEPENDENCIES=6

HEALTH_WAIT=30
STOP_WAIT=${CLOWDY_SERVER_STOP_WAIT:-15}
LAST_DAEMON_BG_PID=
LAST_BACKEND_BG_PID=

die() {
    printf '%s: %s\n' "$PROG" "$*" >&2
    exit 1
}

say() {
    printf '%s\n' "$*"
}

warn() {
    printf 'warning: %s\n' "$*" >&2
}

usage_error() {
    printf '%s: %s\nTry `%s help`.\n' "$PROG" "$*" "$PROG" >&2
    exit 2
}

# ---- where things are -------------------------------------------------------------------------------------------------------------------------

[ -n "${HOME:-}" ] || die 'HOME is not set'

# The tests source this file to call its functions (CLOWDY_SERVER_SOURCE_ONLY): nothing runs, and any system will do.
if [ -z "${CLOWDY_SERVER_SOURCE_ONLY:-}" ] && [ "$(uname -s)" != Linux ]; then
    die 'this is the Linux server package'
fi

SERVER_DIR=${CLOWDY_SERVER_DIR:-$HOME/.local/share/clowdy/server}
SERVER_DIR=${SERVER_DIR%/}
case $SERVER_DIR in
/*) ;;
*) die "CLOWDY_SERVER_DIR must be an absolute path: $SERVER_DIR" ;;
esac
BIN_DIR=${CLOWDY_SERVER_BIN_DIR:-$HOME/.local/bin}
UNIT_DIR=$HOME/.config/systemd/user
ENV_FILE=${CLOWDY_SERVER_ENV_FILE:-$HOME/.config/clowdy/server.env}
BACKEND_ENV_FILE=${CLOWDY_SERVER_BACKEND_ENV_FILE:-$HOME/.config/clowdy/backend.env}
ROLES_FILE=$SERVER_DIR/roles

# The folder of the release this script belongs to, with every link resolved: `current` and ~/.local/bin/clowdy-server are links.
SELF=$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")
RELEASE_DIR=$(dirname "$(dirname "$SELF")")
BUN=$RELEASE_DIR/bun/bun
CTL_JS=$RELEASE_DIR/lib/ctl.js

ctl() {
    "$BUN" "$CTL_JS" "$@"
}

# ---- small helpers ----------------------------------------------------------------------------------------------------------------------------

# A version names a folder and a file: letters, digits and . _ + - only, and it does not start with a dot or a dash.
valid_version() {
    case $1 in
    '' | .* | -* | *[!A-Za-z0-9._+-]*) return 1 ;;
    esac
}

# The value of KEY in the environment file (the unit reads the same file), or nothing. A second argument names another file (the backend's).
env_file_get() {
    local file="${2:-$ENV_FILE}" line key val found=
    [ -f "$file" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        case $line in '' | '#'* | ';'*) continue ;; esac
        key=${line%%=*}
        [ "$key" = "$1" ] || continue
        val=${line#*=}
        case $val in
        \"*\") val=${val#\"}; val=${val%\"} ;;
        \'*\') val=${val#\'}; val=${val%\'} ;;
        esac
        # The last assignment wins, as it does for systemd.
        found=$val
    done <"$file"
    printf '%s' "$found"
}

# Where the daemon keeps its data: what it would pick itself. The service gets its environment from the settings file only, and `run` lets the
# file override the shell, so the file comes first; a CLOWDY_DATA_DIR of the shell only fills in what the file leaves out.
data_dir() {
    local from_file
    from_file=$(env_file_get CLOWDY_DATA_DIR)
    if [ -n "$from_file" ]; then
        printf '%s' "$from_file"
        return
    fi
    if [ -n "${CLOWDY_DATA_DIR:-}" ]; then
        printf '%s' "$CLOWDY_DATA_DIR"
        return
    fi
    printf '%s' "$HOME/.local/share/clowdy/daemon"
}

# Where the backend role keeps its data, by the same rule: its settings file, then the shell, then the default beside the daemon's.
backend_data_dir() {
    local from_file
    from_file=$(env_file_get CLOWDY_BACKEND_DATA_DIR "$BACKEND_ENV_FILE")
    if [ -n "$from_file" ]; then
        printf '%s' "$from_file"
        return
    fi
    if [ -n "${CLOWDY_BACKEND_DATA_DIR:-}" ]; then
        printf '%s' "$CLOWDY_BACKEND_DATA_DIR"
        return
    fi
    printf '%s' "$HOME/.local/share/clowdy/backend"
}

# Exports the environment file's variables, for a daemon that runs in this shell's process (`run`). A second argument names another file.
load_env_file() {
    local file="${1:-$ENV_FILE}" line key val
    [ -f "$file" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        case $line in '' | '#'* | ';'*) continue ;; esac
        key=${line%%=*}
        val=${line#*=}
        case $key in '' | [!A-Za-z_]* | *[!A-Za-z0-9_]*) continue ;; esac
        case $val in
        \"*\") val=${val#\"}; val=${val%\"} ;;
        \'*\') val=${val#\'}; val=${val%\'} ;;
        esac
        export "$key=$val"
    done <"$file"
}

backend_uses_postgres() (
    # These commands operate on the managed service, which reads backend.env.
    unset CLOWDY_BACKEND_POSTGRES_URL
    load_env_file "$BACKEND_ENV_FILE"
    [ "${CLOWDY_BACKEND_POSTGRES_URL+x}" = x ]
)

# ---- roles ------------------------------------------------------------------------------------------------------------------------------------

# The roles of this host, `daemon` first, one line: what the roles file says, or `daemon` for an installation made before roles existed.
roles_get() {
    local text
    text=$(cat "$ROLES_FILE" 2>/dev/null || true)
    normalize_roles "${text:-daemon}"
}

has_role() {
    case " $(roles_get) " in *" $1 "*) return 0 ;; esac
    return 1
}

# A list such as `backend,daemon` or `daemon backend` as `daemon backend`; exit 2 for an unknown or empty one.
normalize_roles() {
    local word daemon=0 backend=0
    for word in $(printf '%s' "$1" | tr ',' ' '); do
        case $word in
        daemon) daemon=1 ;;
        backend) backend=1 ;;
        *) usage_error "unknown role: $word (roles are daemon and backend)" ;;
        esac
    done
    [ "$daemon$backend" != 00 ] || usage_error 'name at least one role: daemon, backend or daemon,backend'
    { [ "$daemon" = 1 ] && printf 'daemon'; [ "$daemon$backend" = 11 ] && printf ' '; [ "$backend" = 1 ] && printf 'backend'; } || true
}

roles_set() {
    mkdir -p "$SERVER_DIR"
    chmod 700 "$SERVER_DIR" || die "could not make server state directory private"
    printf '%s\n' "$1" >"$ROLES_FILE.$$"
    mv -f "$ROLES_FILE.$$" "$ROLES_FILE"
}

# Commands that act on the daemon service alone, on a host whose roles leave the daemon out.
need_daemon_role() {
    has_role daemon || die "this host runs the $(roles_get) role only: the daemon is not one of its roles (\`$PROG roles set daemon,$(roles_get)\` adds it)"
}

# ---- systemd and background fallback ----------------------------------------------------------------------------------------------------------

# A shell that was not started by a login (su, a cron job) lacks the variables that point systemctl --user at the user's manager.
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "${CLOWDY_SERVER_RUNTIME_BASE:-/run/user}/$(id -u)" ]; then
    XDG_RUNTIME_DIR=${CLOWDY_SERVER_RUNTIME_BASE:-/run/user}/$(id -u)
    export XDG_RUNTIME_DIR
fi

if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
    DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
    export DBUS_SESSION_BUS_ADDRESS
fi

# When systemd is PID 1 but the current shell has no user session bus yet (root, docker exec, su, cloud-init), enable lingering for this account
# and wait briefly for the user runtime bus before falling back to detached background mode.
bootstrap_systemd_user() {
    [ "${CLOWDY_SERVER_NO_LINGER_BOOTSTRAP:-0}" = 0 ] || return 1
    [ -d "${CLOWDY_SERVER_SYSTEMD_RUN_DIR:-/run/systemd/system}" ] || return 1
    command -v loginctl >/dev/null 2>&1 || return 1
    local uid user runtime_dir i=0
    uid=$(id -u)
    user=$(id -un)
    runtime_dir=${CLOWDY_SERVER_RUNTIME_BASE:-/run/user}/$uid
    loginctl enable-linger "$user" >/dev/null 2>&1 || true
    while [ "$i" -lt 10 ]; do
        [ -S "$runtime_dir/bus" ] && break
        sleep 0.2 2>/dev/null || { sleep 1; i=$((i + 4)); }
        i=$((i + 1))
    done
    if [ -d "$runtime_dir" ]; then
        XDG_RUNTIME_DIR=$runtime_dir
        export XDG_RUNTIME_DIR
    fi
    if [ -S "$runtime_dir/bus" ]; then
        DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime_dir/bus
        export DBUS_SESSION_BUS_ADDRESS
    fi
    systemctl --user show-environment >/dev/null 2>&1
}

SYSTEMD_STATE=
have_systemd() {
    if [ -z "$SYSTEMD_STATE" ]; then
        if command -v systemctl >/dev/null 2>&1 &&
            { systemctl --user show-environment >/dev/null 2>&1 || bootstrap_systemd_user; }; then
            SYSTEMD_STATE=yes
        else
            SYSTEMD_STATE=no
        fi
    fi
    [ "$SYSTEMD_STATE" = yes ]
}

sc() {
    systemctl --user "$@"
}

# A unit that failed too often in a row refuses to start until it is reset. The daemon's unit unless a second argument names another.
sc_start() {
    local unit="${2:-$UNIT}"
    sc reset-failed "$unit" >/dev/null 2>&1 || true
    sc "$1" "$unit"
}

daemon_log_file() {
    printf '%s/logs/daemon.log' "$(data_dir)"
}

backend_log_file() {
    printf '%s/logs/backend.log' "$(backend_data_dir)"
}

# Launches the daemon detached from the terminal when no systemd user manager is available; output goes to <data>/logs/daemon.log.
start_daemon_bg() {
    local dir="${1:-}" logs_dir log_file
    if [ -z "$dir" ]; then
        if [ -d "$SERVER_DIR/current" ]; then
            dir=$SERVER_DIR/current
        else
            dir=$RELEASE_DIR
        fi
    fi
    check_release_dir "$dir"
    secure_data_dir
    logs_dir=$(data_dir)/logs
    mkdir -p "$logs_dir"
    chmod 700 "$logs_dir" || die "could not make $logs_dir private (0700)"
    log_file=$logs_dir/daemon.log
    (
        cd "$HOME" 2>/dev/null || true
        CLOWDY_SYSTEM_SKILLS_DIR=$dir/system-skills
        CLOWDY_RG=$dir/rg
        CLOWDY_RTK=$dir/rtk-bin/rtk
        PATH=$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.npm-global/bin:$HOME/.claude/local:$PATH
        export CLOWDY_SYSTEM_SKILLS_DIR CLOWDY_RG CLOWDY_RTK PATH
        load_env_file
        unset CLOWDY_SERVER_DIR CLOWDY_SERVER_BACKGROUND
        if [ "$dir" = "$SERVER_DIR/current" ]; then
            CLOWDY_SERVER_DIR=$(cd "$SERVER_DIR" && pwd -P)
            CLOWDY_SERVER_ENV_FILE=$ENV_FILE
            CLOWDY_SERVER_BACKGROUND=1
            export CLOWDY_SERVER_DIR CLOWDY_SERVER_ENV_FILE CLOWDY_SERVER_BACKGROUND
        fi
        if command -v setsid >/dev/null 2>&1; then
            exec setsid "$dir/bun/bun" "$dir/daemon/main.js"
        elif command -v nohup >/dev/null 2>&1; then
            exec nohup "$dir/bun/bun" "$dir/daemon/main.js"
        else
            exec "$dir/bun/bun" "$dir/daemon/main.js"
        fi
    ) </dev/null >>"$log_file" 2>&1 9>&- 8>&- &
    LAST_DAEMON_BG_PID=$!
}

# Launches the backend detached from the terminal when no systemd user manager is available; output goes to <backend data>/logs/backend.log.
start_backend_bg() {
    local dir="${1:-}" logs_dir log_file
    if [ -z "$dir" ]; then
        if [ -d "$SERVER_DIR/current" ]; then
            dir=$SERVER_DIR/current
        else
            dir=$RELEASE_DIR
        fi
    fi
    check_release_dir "$dir"
    secure_backend_data_dir
    logs_dir=$(backend_data_dir)/logs
    mkdir -p "$logs_dir"
    chmod 700 "$logs_dir" || die "could not make $logs_dir private (0700)"
    log_file=$logs_dir/backend.log
    (
        cd "$HOME" 2>/dev/null || true
        CLOWDY_BACKEND_DATA_DIR=$(backend_data_dir)
        export CLOWDY_BACKEND_DATA_DIR
        load_env_file "$BACKEND_ENV_FILE"
        if command -v setsid >/dev/null 2>&1; then
            exec setsid "$dir/bun/bun" "$dir/daemon/backend.js"
        elif command -v nohup >/dev/null 2>&1; then
            exec nohup "$dir/bun/bun" "$dir/daemon/backend.js"
        else
            exec "$dir/bun/bun" "$dir/daemon/backend.js"
        fi
    ) </dev/null >>"$log_file" 2>&1 9>&- 8>&- &
    LAST_BACKEND_BG_PID=$!
}

# True while `pid` is live and not an unreaped zombie (in containers without an init reaper, exited background processes stay in state Z).
pid_alive() {
    local stat
    kill -0 "$1" 2>/dev/null || return 1
    if [ -r "/proc/$1/stat" ]; then
        stat=$(cat "/proc/$1/stat" 2>/dev/null || true)
        case ${stat##*) } in Z*) return 1 ;; esac
    elif command -v ps >/dev/null 2>&1; then
        stat=$(ps -o stat= -p "$1" 2>/dev/null || true)
        case $stat in *Z*) return 1 ;; esac
    fi
    return 0
}

# Sends SIGTERM to `pid`, waits up to `limit` seconds for it to exit, then falls back to SIGKILL and waits briefly.
stop_pid() {
    local pid="$1" limit="${2:-$STOP_WAIT}" i=0 max_ticks
    case $pid in '' | *[!0-9]*) return 1 ;; esac
    pid_alive "$pid" || return 0
    kill -TERM "$pid" 2>/dev/null || true
    max_ticks=$((limit * 5))
    while [ "$i" -lt "$max_ticks" ]; do
        pid_alive "$pid" || return 0
        sleep 0.2 2>/dev/null || { sleep 1; i=$((i + 4)); }
        i=$((i + 1))
    done
    pid_alive "$pid" || return 0
    kill -KILL "$pid" 2>/dev/null || true
    i=0
    while [ "$i" -lt 25 ]; do
        pid_alive "$pid" || return 0
        sleep 0.2 2>/dev/null || { sleep 1; i=$((i + 4)); }
        i=$((i + 1))
    done
    ! pid_alive "$pid"
}

stop_daemon_bg() {
    local pid=''
    if read_health; then
        pid=$(health_value pid)
    fi
    [ -n "$pid" ] || return 0
    stop_pid "$pid"
}

stop_backend_bg() {
    local pid=''
    if read_backend_health; then
        pid=$(backend_value pid)
    fi
    [ -n "$pid" ] || return 0
    stop_pid "$pid"
}

backend_active() {
    if have_systemd; then
        [ "$(sc is-active "$BACKEND_UNIT" 2>/dev/null || true)" = active ]
    else
        read_backend_health
    fi
}

# The backend is meant to run: running, starting, restarting after a crash or failed too often; everything but stopped. Such a unit may start
# again by itself, so its database is touched only after it is stopped.
backend_wanted() {
    if have_systemd; then
        case $(sc is-active "$BACKEND_UNIT" 2>/dev/null || true) in
        inactive | unknown | '') return 1 ;;
        esac
        return 0
    fi
    read_backend_health
}

# Stops the backend and confirms it: true only when systemd reports the unit stopped (or failed, which also means no process) or the background
# process has exited, so its database can be replaced.
stop_backend() {
    if have_systemd; then
        sc stop "$BACKEND_UNIT" || true
        case $(sc is-active "$BACKEND_UNIT" 2>/dev/null || true) in
        inactive | failed) return 0 ;;
        esac
        return 1
    fi
    stop_backend_bg || return 1
    if [ -n "${LAST_BACKEND_BG_PID:-}" ]; then
        stop_pid "$LAST_BACKEND_BG_PID" || return 1
        LAST_BACKEND_BG_PID=
    fi
    return 0
}

service_active() {
    if have_systemd; then
        [ "$(sc is-active "$UNIT" 2>/dev/null || true)" = active ]
    else
        read_health
    fi
}

# The service is meant to run: running, or on its way (restarting after a crash, failed too often): everything but stopped.
service_wanted() {
    if have_systemd; then
        case $(sc is-active "$UNIT" 2>/dev/null || true) in
        inactive | unknown | '') return 1 ;;
        esac
        return 0
    fi
    read_health
}

# ---- one command at a time -------------------------------------------------------------------------------------------------------------------

STAGING=
UPDATE_DOWNLOAD=
SUPERSEDED_VERSION=
# Set while an upgrade holds the backend stopped for its copy, to the release it ran: an exit before the upgrade hands it on starts it again there.
BACKEND_HELD=

# What a command that stops leaves behind: its unpacking folder, and a backend it stopped.
MANUAL_UPDATE_ID=
MANUAL_UPDATE_VERSION=
MANUAL_UPDATE_FINISHED=0
DEFERRED_UPDATE=0
UPDATE_WORKER_LOCKED=0
UPDATE_PHASE=
RESERVED_DAEMON_PID=

cleanup() {
    local update_exit=$?
    # Interrupted preparation/waiting is recoverable. Activation failures retain the existing rollback result.
    if [ "$DEFERRED_UPDATE" = 1 ] && [ "$update_exit" = 143 ] && [ "$UPDATE_PHASE" != activating ]; then
        [ -z "$STAGING" ] || rm -rf "$STAGING"
        return
    fi
    if [ -n "$MANUAL_UPDATE_ID" ] && [ "$MANUAL_UPDATE_FINISHED" = 0 ]; then
        local update_status=failed
        [ "$update_exit" != "$EXIT_ACTIVE_RUNS" ] || update_status=busy
        ctl server-update-state "$SERVER_DIR" "$MANUAL_UPDATE_ID" "$MANUAL_UPDATE_VERSION" "$update_status" || true
    fi
    [ "$DEFERRED_UPDATE" = 0 ] || ctl server-update-pending "$SERVER_DIR" clear || true
    if [ -n "$SUPERSEDED_VERSION" ] && [ "$(current_version || true)" != "$SUPERSEDED_VERSION" ] &&
        [ ! -e "$SERVER_DIR/releases/$SUPERSEDED_VERSION" ] && [ ! -L "$SERVER_DIR/releases/$SUPERSEDED_VERSION" ]; then
        mv "$STAGING/.superseded" "$SERVER_DIR/releases/$SUPERSEDED_VERSION" || warn "could not restore the superseded release"
    fi
    [ -z "$STAGING" ] || rm -rf "$STAGING"
    [ -z "$UPDATE_DOWNLOAD" ] || rm -rf "$UPDATE_DOWNLOAD"
    if [ -n "$BACKEND_HELD" ]; then
        if [ "$(current_version || true)" = "$BACKEND_HELD" ]; then
            if have_systemd; then
                sc_start start "$BACKEND_UNIT" >/dev/null 2>&1 || warn "$BACKEND_UNIT is stopped: \`$PROG backend start\`"
            else
                start_backend_bg "$SERVER_DIR/releases/$BACKEND_HELD" >/dev/null 2>&1 || warn "the backend is stopped: \`$PROG backend start\`"
            fi
        else
            warn "$BACKEND_UNIT is stopped, and \`current\` no longer points at $BACKEND_HELD: see \`$PROG status\` before you start it"
        fi
    fi
}

# install, upgrade, rollback and uninstall change the same folders and the same service, so a second one at the same time is refused rather
# than interleaved (two upgrades would both place the release and write the backup under one name). The lock is flock's, held on a descriptor
# for as long as this process lives: it goes with the process however it ends. flock is required.
acquire_lock() {
    command -v flock >/dev/null 2>&1 || die 'installation changes require flock'
    check_fresh_path "$SERVER_DIR"
    [ ! -L "$SERVER_DIR" ] || die 'installation refused: server path is a link'
    [ ! -L "$SERVER_DIR/.lock" ] || die 'installation refused: lock is a link'
    [ ! -e "$SERVER_DIR/.lock" ] || [ -f "$SERVER_DIR/.lock" ] || die 'installation refused: invalid lock file'
    mkdir -p "$SERVER_DIR"
    chmod 700 "$SERVER_DIR" || die "could not make server state directory private"
    exec 9>>"$SERVER_DIR/.lock"
    if ! flock -n 9; then
        [ "$DEFERRED_UPDATE" = 0 ] || return 1
        if [ -n "$MANUAL_UPDATE_ID" ]; then
            warn "another $PROG command is changing this installation: wait for it to finish"
            exit "$EXIT_ACTIVE_RUNS"
        fi
        die "another $PROG command is changing this installation: wait for it to finish"
    fi
}

check_fresh_path() {
    local path="$1" parent
    case $path in /*) ;; *) die 'first installation refused: paths must be absolute' ;; esac
    parent=$(dirname "$path")
    if [ "$parent" != "$path" ]; then
        check_fresh_path "$parent"
        if [ -e "$parent" ] || [ -L "$parent" ]; then
            [ -d "$parent" ] || die "first installation refused: cannot inspect $parent"
        fi
    fi
    if [ -e "$path" ] || [ -L "$path" ]; then
        if [ -d "$path" ]; then
            if [ ! -x "$path" ] || ! ls -A "$path" >/dev/null 2>&1; then
                die "first installation refused: cannot inspect $path"
            fi
        fi
    fi
}

# A fresh install must not reuse a partial installation or a data folder left by an uninstall.
assert_fresh_install() {
    local entry data state
    for entry in "$SERVER_DIR"/* "$SERVER_DIR"/.[!.]* "$SERVER_DIR"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        case $entry in
        "$SERVER_DIR/.lock") ;;
        *) die 'first installation refused: server files already exist' ;;
        esac
    done
    for entry in "$BIN_DIR/clowdy-server" "$UNIT_DIR/$UNIT" "$UNIT_DIR/$UNIT.new" "$ENV_FILE"; do
        check_fresh_path "$entry"
        [ ! -e "$entry" ] && [ ! -L "$entry" ] || die 'first installation refused: server configuration already exists'
    done
    if [ -d "$UNIT_DIR" ]; then
        entry=$(find -L "$UNIT_DIR" -name "$UNIT" -print 2>/dev/null) || die 'first installation refused: cannot inspect service links'
        [ -z "$entry" ] || die 'first installation refused: daemon service links already exist'
    fi
    data=$(data_dir)
    for entry in "$data" "$HOME/.local/share/clowdy/daemon"; do
        check_fresh_path "$entry"
        [ ! -e "$entry" ] && [ ! -L "$entry" ] || die 'first installation refused: daemon data already exists'
    done
    case " ${2:-daemon} " in
    *" backend "*)
        for entry in "$UNIT_DIR/$BACKEND_UNIT" "$BACKEND_ENV_FILE" "$(backend_data_dir)"; do
            check_fresh_path "$entry"
            [ ! -e "$entry" ] && [ ! -L "$entry" ] || die "first installation refused: backend configuration or data already exists ($entry)"
        done
        ;;
    esac
    have_systemd || return 0
    state=$(sc show "$UNIT" -p LoadState --value 2>/dev/null) || die 'first installation refused: cannot inspect the daemon service'
    [ "$state" = not-found ] || die 'first installation refused: daemon service exists or its state is unknown'
    state=$(sc show "$UNIT" -p ActiveState --value 2>/dev/null) || die 'first installation refused: cannot inspect the daemon service'
    [ "$state" = inactive ] || die 'first installation refused: daemon service is active or its state is unknown'
}

# ---- releases and state -----------------------------------------------------------------------------------------------------------------------

current_version() {
    local target
    target=$(readlink "$SERVER_DIR/current" 2>/dev/null || true)
    [ -n "$target" ] && basename "$target"
}

state_get() {
    [ -f "$SERVER_DIR/state" ] || return 0
    sed -n "s/^$1=//p" "$SERVER_DIR/state" | head -n 1
}

state_set() {
    local tmp="$SERVER_DIR/state.$$"
    mkdir -p "$SERVER_DIR"
    chmod 700 "$SERVER_DIR" || die "could not make server state directory private"
    { [ -f "$SERVER_DIR/state" ] && grep -v "^$1=" "$SERVER_DIR/state" || true; printf '%s=%s\n' "$1" "$2"; } >"$tmp"
    mv -f "$tmp" "$SERVER_DIR/state"
}

state_clear() {
    [ -f "$SERVER_DIR/state" ] || return 0
    local tmp="$SERVER_DIR/state.$$"
    { grep -v "^$1=" "$SERVER_DIR/state" || true; } >"$tmp"
    mv -f "$tmp" "$SERVER_DIR/state"
}

# The database copy of the last upgrade, and the release it was taken under: the one that can read it, which `rollback --restore-backup` needs to know.
backup_state_set() {
    state_set backup "$1"
    state_set backup_from "$2"
}

backup_state_clear() {
    state_clear backup
    state_clear backup_from
}

# The backend's copy of the last upgrade, the release it was taken under, and its schema version (`PRAGMA user_version`): a database whose
# version has moved since was migrated by the newer release, and the release of the copy cannot open it.
backend_backup_state_set() {
    state_set backend_backup "$1"
    state_set backend_backup_from "$2"
    state_set backend_schema "$3"
}

backend_backup_state_clear() {
    state_clear backend_backup
    state_clear backend_backup_from
    state_clear backend_schema
}

# A backup file name in `dir` that no file has: <kind>-<UTC time>-<tail>.db, with a retry number when an earlier one in the same second took it.
backup_name() {
    local dir="$1" kind="$2" tail="$3" stamp name suffix=0
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    name=$dir/$kind-$stamp-$tail.db
    while [ -e "$name" ] || [ -L "$name" ]; do
        suffix=$((suffix + 1))
        name=$dir/$kind-$stamp-retry-$(printf '%08d' "$suffix")-$tail.db
    done
    printf '%s' "$name"
}

# What this machine is called in a package name.
host_arch() {
    case $(uname -m) in
    x86_64 | amd64) echo x64 ;;
    aarch64 | arm64) echo arm64 ;;
    *) uname -m ;;
    esac
}

# A release folder that this machine can run: the files are there, it was built for this architecture, and its Bun starts.
check_release_dir() {
    local dir="$1" arch version
    [ -f "$dir/VERSION" ] && [ -x "$dir/bun/bun" ] && [ -f "$dir/daemon/main.js" ] && [ -f "$dir/lib/ctl.js" ] || die "$dir is not a Clowdy server package (VERSION, bun/bun, daemon/main.js or lib/ctl.js is missing)"
    version=$(cat "$dir/VERSION")
    valid_version "$version" || die "$dir/VERSION is not a version: $version"
    arch=$(cat "$dir/ARCH" 2>/dev/null || true)
    [ "$arch" = "$(host_arch)" ] || die "this package is built for ${arch:-an unknown architecture} (linux-$arch), and this machine is linux-$(host_arch)"
    "$dir/bun/bun" --version >/dev/null 2>&1 || die "the Bun of this package does not start on this machine (a musl distribution, or a kernel or glibc that is too old; see the documentation)"
}

# Whether the last place_release made the release folder, as opposed to finding it there: a failed upgrade removes only what it made.
PLACED=0

# Puts the package at `dir` in releases/<its version>. A version that is installed stays as it is: a release is not edited after it is placed.
place_release() {
    local src="$1" version="$2" dest staging
    dest=$SERVER_DIR/releases/$version
    PLACED=0
    mkdir -p "$SERVER_DIR/releases"
    if [ -d "$dest" ]; then
        [ "$(cd "$src" && pwd -P)" = "$(cd "$dest" && pwd -P)" ] || say "release $version is installed already, keeping it"
        return 0
    fi
    PLACED=1
    case $src in
    # Unpacked by `upgrade` into this very folder: moved, not copied again.
    "$SERVER_DIR"/releases/.staging-unpack-*)
        mv "$src" "$dest"
        return 0
        ;;
    esac
    staging=$SERVER_DIR/releases/.staging-$version-$$
    rm -rf "$staging"
    if ! cp -a "$src" "$staging"; then
        rm -rf "$staging"
        die "could not copy the package into $SERVER_DIR/releases (is the disk full?)"
    fi
    mv "$staging" "$dest"
}

# Points `current` at releases/<version> in one step: a rename over the old link, so it never points nowhere. (`mv -T` is GNU coreutils and BusyBox;
# where it is missing the link is replaced in two steps.)
switch_current() {
    local tmp="$SERVER_DIR/.current.$$"
    rm -f "$tmp"
    ln -s "releases/$1" "$tmp"
    if ! mv -Tf "$tmp" "$SERVER_DIR/current" 2>/dev/null; then
        rm -f "$tmp"
        ln -sfn "releases/$1" "$SERVER_DIR/current"
    fi
}

# Everything but the current and the previous release, and the half-copied ones.
prune_releases() {
    local keep_a keep_b dir name
    keep_a=$(current_version)
    keep_b=$(state_get previous)
    for dir in "$SERVER_DIR"/releases/* "$SERVER_DIR"/releases/.staging-*; do
        [ -d "$dir" ] || continue
        name=$(basename "$dir")
        case $name in .staging-*) rm -rf "$dir"; continue ;; esac
        [ "$name" = "$keep_a" ] || [ "$name" = "$keep_b" ] || rm -rf "$dir"
    done
}

# The pre-upgrade backups older than the two newest go, except the ones `rollback --restore-backup` would put back. Backups the person made
# (`backup`), the copies a rollback or a failed upgrade kept (`before-rollback-*`, `failed-upgrade-*`) and the backend's own copy of a schema
# upgrade (`backend.v9-*.sqlite`, beside its database) are never deleted here.
prune_backups() {
    local dir="$1/backups" count=0 name keep keep_backend
    [ -d "$dir" ] || return 0
    keep=$(state_get backup)
    keep_backend=$(state_get backend_backup)
    # The names are ours (a UTC time stamp and a version, no white space), so the newest sort first in reverse order; the folder is the one place
    # a path can hold spaces, which is why the loop is over names inside it.
    for name in $(cd "$dir" && ls -1r pre-upgrade-*.db 2>/dev/null || true); do
        count=$((count + 1))
        [ "$count" -le 2 ] || [ "$dir/$name" = "$keep" ] || [ "$dir/$name" = "$keep_backend" ] || rm -f "$dir/$name"
    done
}

# ---- the daemon's own answer ------------------------------------------------------------------------------------------------------------------

HEALTH=
# Fills HEALTH with the key=value lines of the running daemon's /v1/health; false when it does not answer.
read_health() {
    HEALTH=$(ctl health "$(data_dir)" 2>/dev/null) || { HEALTH=; return 1; }
}

health_value() {
    printf '%s\n' "$HEALTH" | sed -n "s/^$1=//p" | head -n 1
}

# Waits for a daemon that answers, as `version` and not as process `not_pid` when they are given; prints nothing, sets HEALTH.
wait_healthy() {
    local seconds="$1" version="${2:-}" not_pid="${3:-}"
    set -- "$(data_dir)" "$seconds"
    [ -z "$version" ] || set -- "$@" --version "$version"
    [ -z "$not_pid" ] || set -- "$@" --not-pid "$not_pid"
    HEALTH=$(ctl wait "$@" 2>/dev/null) || { HEALTH=; return 1; }
}

describe_wait_failure() {
    # The reason is on stderr: the success lines of stdout are dropped.
    # shellcheck disable=SC2069
    ctl wait "$(data_dir)" 0 2>&1 >/dev/null || true
}

# ---- unit and service -------------------------------------------------------------------------------------------------------------------------

# Writes the unit that the release at `dir` describes; true when the file changed.
write_unit() {
    local dir="$1" root text current_text=
    root=$(cd "$SERVER_DIR" && pwd -P) || die "could not resolve $SERVER_DIR"
    # The folders after the environment file are for a rollback: an older release's unit lists them as its writable paths.
    text=$("$dir/bun/bun" "$dir/lib/ctl.js" unit "$HOME" "$root" "$ENV_FILE" "$(data_dir)" "$(env_file_get CLOWDY_PROJECTS_DIR)" "$(env_file_get CLOWDY_WORKSPACES_DIR)")
    [ ! -f "$UNIT_DIR/$UNIT" ] || current_text=$(cat "$UNIT_DIR/$UNIT")
    [ "$text" != "$current_text" ] || return 1
    mkdir -p "$UNIT_DIR"
    printf '%s\n' "$text" >"$UNIT_DIR/$UNIT.new"
    mv -f "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
    return 0
}

# Install both units before enabling the timer. They follow `current`, so an automatic restart leaves its updater alone.
setup_auto_update_timer() {
    local name kind text changed=0
    [ -f "$RELEASE_DIR/RELEASE-SOURCE.json" ] || return 0
    mkdir -p "$UNIT_DIR"
    for kind in service timer; do
        name=clowdy-server-update.$kind
        text=$(ctl "auto-update-$kind" "$HOME" "$SERVER_DIR" "$ENV_FILE")
        [ -n "$text" ] || die "could not render $name"
        if [ "$text" != "$(cat "$UNIT_DIR/$name" 2>/dev/null || true)" ]; then
            printf '%s\n' "$text" >"$UNIT_DIR/$name.new"
            mv -f "$UNIT_DIR/$name.new" "$UNIT_DIR/$name"
            changed=1
        fi
    done
    [ "$changed" = 0 ] || sc daemon-reload
    if ! sc is-enabled --quiet "$AUTO_UPDATE_TIMER" || ! sc is-active --quiet "$AUTO_UPDATE_TIMER"; then
        sc --no-block enable --now "$AUTO_UPDATE_TIMER"
    fi
}

# The same for the backend role's unit; true when the file changed.
write_backend_unit() {
    local dir="$1" text current_text=
    # Called in conditions, where `set -e` is off: a release whose helper cannot render the unit must not leave an empty one.
    text=$("$dir/bun/bun" "$dir/lib/ctl.js" backend-unit "$HOME" "$SERVER_DIR" "$BACKEND_ENV_FILE" "$(backend_data_dir)") && [ -n "$text" ] ||
        die "the release at $dir cannot write the backend unit"
    [ ! -f "$UNIT_DIR/$BACKEND_UNIT" ] || current_text=$(cat "$UNIT_DIR/$BACKEND_UNIT")
    [ "$text" != "$current_text" ] || return 1
    mkdir -p "$UNIT_DIR"
    printf '%s\n' "$text" >"$UNIT_DIR/$BACKEND_UNIT.new"
    mv -f "$UNIT_DIR/$BACKEND_UNIT.new" "$UNIT_DIR/$BACKEND_UNIT"
    return 0
}

# The backend's folder holds its credentials (`local-credentials.json`) and every team's tasks: private, and never a folder of the daemon's or
# the home folder. Run by the backend unit before every start, which does not start when this fails.
# Startup cannot repair configuration outside the unit's writable data paths.
check_private_env() {
    local file="$1" mode parent
    [ -e "$file" ] || return 0
    parent=$(dirname "$file")
    mode=$(stat -c %a "$parent" 2>/dev/null || stat -f %Lp "$parent") || die "cannot inspect credential directory"
    [ "$mode" = 700 ] || die "credential directory $parent must be private (0700)"
    mode=$(stat -c %a "$file" 2>/dev/null || stat -f %Lp "$file") || die "cannot inspect credential file"
    [ "$mode" = 600 ] || die "credential file $file must be private (0600)"
}

secure_backend_data_dir() {
    check_private_env "$BACKEND_ENV_FILE"
    local data daemon_data
    data=$(backend_data_dir)
    daemon_data=$(data_dir)
    case $data in
    /*) ;;
    *) die "CLOWDY_BACKEND_DATA_DIR must be an absolute path: $data" ;;
    esac
    case ${data%/} in
    '' | "${HOME%/}") die "refusing $data as the backend's data folder: use a folder of its own" ;;
    "${daemon_data%/}") die "the backend's data folder $data is the daemon's: set CLOWDY_BACKEND_DATA_DIR in $BACKEND_ENV_FILE to a folder of its own" ;;
    esac
    case ${daemon_data%/}/ in
    "${data%/}"/*) die "the daemon's data folder $daemon_data is inside the backend's $data: give the backend a folder of its own" ;;
    esac
    case ${data%/}/ in
    "${daemon_data%/}"/*) die "the backend's data folder $data is inside the daemon's $daemon_data: give the backend a folder of its own" ;;
    esac
    case ${HOME%/}/ in
    "${data%/}"/*) die "your home folder is inside $data: give the backend a folder of its own" ;;
    esac
    mkdir -p "$data"
    chmod 700 "$data" 2>/dev/null || die "could not make $data private (0700)"
}

# A port that is free now, from the bundled Bun; nothing when it cannot tell.
free_port() {
    "$BUN" -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true);' 2>/dev/null || true
}

# The backend's own settings, beside the daemon's and apart from them. Mode 0600: TLS key paths and the host it listens on. The port is fixed
# here once: paired machines keep the URL they paired with, and a backend that picked a new port at every start would leave them offline.
write_backend_env_template() {
    local port
    mkdir -p "$(dirname "$BACKEND_ENV_FILE")"
    chmod 700 "$(dirname "$BACKEND_ENV_FILE")" || die "could not make credential directory private"
    [ ! -f "$BACKEND_ENV_FILE" ] || chmod 600 "$BACKEND_ENV_FILE" || die "could not make credentials private"
    [ ! -e "$BACKEND_ENV_FILE" ] || return 0
    port=$(free_port)
    case $port in '' | *[!0-9]*) port= ;; esac
    [ -n "$port" ] || warn "could not pick a port for the backend: set CLOWDY_BACKEND_PORT in $BACKEND_ENV_FILE, or paired machines lose it at every restart"
    (
        umask 077
        cat >"$BACKEND_ENV_FILE" <<'EOF'
# Settings of the Clowdy backend service, one KEY=value per line, read by systemd (and by `clowdy-server backend run`) at every start.
# Restart after a change: clowdy-server backend restart
#
# Where the backend keeps its database and credentials (default: ~/.local/share/clowdy/backend); never the daemon's folder:
# CLOWDY_BACKEND_DATA_DIR=/srv/clowdy/backend
# The port, fixed at install so that paired machines find the backend after a restart (without it: a new free port at every start):
# Beyond loopback only with TLS: the address to listen on, PEM certificate and key, and the names clients use (a Tailscale name):
# CLOWDY_BACKEND_HOST=100.100.100.100
# CLOWDY_BACKEND_TLS_CERT=/home/me/.config/clowdy/backend.crt
# CLOWDY_BACKEND_TLS_KEY=/home/me/.config/clowdy/backend.key
# CLOWDY_BACKEND_ALLOWED_HOSTS=backend.example.ts.net
# For `clowdy-server backend admin` against a self-signed certificate: the PEM file to trust
# CLOWDY_BACKEND_CA=/home/me/.config/clowdy/backend.crt
EOF
        [ -z "$port" ] || printf 'CLOWDY_BACKEND_PORT=%s\n' "$port" >>"$BACKEND_ENV_FILE"
    )
}

BACKEND_HEALTH=
read_backend_health() {
    BACKEND_HEALTH=$(ctl backend-health "$(backend_data_dir)" 2>/dev/null) || { BACKEND_HEALTH=; return 1; }
}

backend_value() {
    printf '%s\n' "$BACKEND_HEALTH" | sed -n "s/^$1=//p" | head -n 1
}

# Waits for the backend to answer, from a process other than `not_pid` when given; sets BACKEND_HEALTH.
wait_backend_healthy() {
    local seconds="$1" not_pid="${2:-}"
    set -- "$(backend_data_dir)" "$seconds"
    [ -z "$not_pid" ] || set -- "$@" --not-pid "$not_pid"
    BACKEND_HEALTH=$(ctl backend-wait "$@" 2>/dev/null) || { BACKEND_HEALTH=; return 1; }
}

describe_backend_failure() {
    # shellcheck disable=SC2069
    ctl backend-health "$(backend_data_dir)" 2>&1 >/dev/null || true
}

report_backend_healthy() {
    say "backend:    healthy, pid $(backend_value pid), $(backend_value url), id $(backend_value backendId)"
    say "data:       $(backend_data_dir)"
}

# Starts `roles` from the release at `dir` (systemd user units when available, detached background processes otherwise), then checks that each answers.
start_roles() {
    local roles="$1" dir="$2" unit_changed=0 run_dir
    if have_systemd; then
        case " $roles " in
        *" daemon "*)
            write_unit "$dir" && unit_changed=1
            sc daemon-reload
            sc cat "$UNIT" >/dev/null 2>&1 || die "systemd does not see $UNIT_DIR/$UNIT"
            sc enable "$UNIT" >/dev/null 2>&1 || die "could not enable $UNIT"
            if service_active; then
                if [ "$unit_changed" = 1 ]; then
                    sc_start restart || die "could not restart $UNIT"
                    say "service:    $UNIT restarted with the new unit"
                else
                    say "service:    $UNIT is running already"
                fi
            else
                sc_start start || die "could not start $UNIT (see: $PROG logs)"
                say "service:    $UNIT started"
            fi
            ;;
        esac
        case " $roles " in
        *" backend "*)
            unit_changed=0
            write_backend_unit "$dir" && unit_changed=1
            sc daemon-reload
            sc cat "$BACKEND_UNIT" >/dev/null 2>&1 || die "systemd does not see $UNIT_DIR/$BACKEND_UNIT"
            sc enable "$BACKEND_UNIT" >/dev/null 2>&1 || die "could not enable $BACKEND_UNIT"
            if backend_active && [ "$unit_changed" = 0 ]; then
                say "service:    $BACKEND_UNIT is running already"
            else
                sc_start restart "$BACKEND_UNIT" || die "could not start $BACKEND_UNIT (see: $PROG backend logs)"
                say "service:    $BACKEND_UNIT started"
            fi
            ;;
        esac
        ensure_linger
    else
        run_dir=$SERVER_DIR/current
        [ -d "$run_dir" ] || run_dir=$dir
        case " $roles " in
        *" daemon "*)
            if service_active; then
                say "service:    daemon is running already (background process)"
            else
                start_daemon_bg "$run_dir" || die "could not start the daemon (see: $PROG logs)"
                say "service:    background process (no systemd user manager)"
            fi
            ;;
        esac
        case " $roles " in
        *" backend "*)
            if backend_active; then
                say "service:    backend is running already (background process)"
            else
                start_backend_bg "$run_dir" || die "could not start the backend (see: $PROG backend logs)"
                say "service:    backend background process (no systemd user manager)"
            fi
            ;;
        esac
    fi
    case " $roles " in
    *" daemon "*)
        if wait_healthy "$HEALTH_WAIT"; then
            report_healthy
        else
            warn "the daemon did not answer within ${HEALTH_WAIT}s ($(describe_wait_failure)); see: $PROG logs"
            exit 1
        fi
        ;;
    esac
    case " $roles " in
    *" backend "*)
        if wait_backend_healthy "$HEALTH_WAIT"; then
            report_backend_healthy
        else
            warn "the backend did not answer within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
            exit 1
        fi
        ;;
    esac
}

# The daemon makes its data folder with the account's umask, which on most hosts lets the group in. Its database holds the person's chats, so
# the folder is closed to everyone else before every start (the unit's ExecStartPre; the files inside keep the modes the daemon gives them,
# `daemon.json` 0600). Only a folder that is plainly the daemon's own: never the root or the home folder, whatever CLOWDY_DATA_DIR says.
secure_data_dir() {
    check_private_env "$ENV_FILE"
    local data
    data=$(data_dir)
    case $data in
    '' | / | "$HOME" | "$HOME"/) die 'refusing unsafe data directory' ;;
    /*) ;;
    *) die 'data directory must be absolute' ;;
    esac
    mkdir -p "$data"
    chmod 700 "$data" 2>/dev/null || die "could not make $data private (0700)"
}

# An environment file the account edits: it survives upgrades, the unit does not. Mode 0600, because API keys go there.
write_env_template() {
    mkdir -p "$(dirname "$ENV_FILE")"
    chmod 700 "$(dirname "$ENV_FILE")" || die "could not make credential directory private"
    [ ! -f "$ENV_FILE" ] || chmod 600 "$ENV_FILE" || die "could not make credentials private"
    [ ! -e "$ENV_FILE" ] || return 0
    (
        umask 077
        cat >"$ENV_FILE" <<'EOF'
# Settings of the Clowdy daemon service, one KEY=value per line, read by systemd (and by `clowdy-server run`) at every start.
# Restart after a change: clowdy-server restart
#
# The agent a chat uses when neither the chat nor its project names one (claude, codex, ...):
# CLOWDY_ENGINE=claude
# Where the daemon keeps its database and its token (default: ~/.local/share/clowdy/daemon):
# CLOWDY_DATA_DIR=/srv/clowdy/data
# Where projects and chat workspaces are made (default: ~/Clowdy/projects and ~/Clowdy/workspaces):
# CLOWDY_PROJECTS_DIR=/srv/clowdy/projects
# CLOWDY_WORKSPACES_DIR=/srv/clowdy/workspaces
# Folders of the account's tools that agents need on their PATH, ahead of the service's own:
# PATH=/home/me/.nvm/versions/node/v22.0.0/bin:/usr/local/bin:/usr/bin:/bin
EOF
    )
}

# Lingering keeps the user's systemd manager, and so the daemon, alive after the last session logs out. Switching it on is an ordinary
# request of the account itself on most distributions, but a host with a stricter policy wants root.
ensure_linger() {
    local user
    user=$(id -un)
    command -v loginctl >/dev/null 2>&1 || {
        warn "loginctl is missing: the service may stop when you log out"
        return 0
    }
    if loginctl show-user "$user" -p Linger 2>/dev/null | grep -q '=yes'; then
        say "lingering:  on (the service keeps running after you log out)"
        return 0
    fi
    if loginctl enable-linger "$user" >/dev/null 2>&1; then
        say "lingering:  switched on (the service keeps running after you log out)"
        return 0
    fi
    warn "lingering is off and this account may not switch it on: the service stops when your last session ends"
    warn "ask someone with root to run:  loginctl enable-linger $user"
}

# ---- commands ---------------------------------------------------------------------------------------------------------------------------------

cmd_version() {
    cat "$RELEASE_DIR/VERSION" 2>/dev/null || die "no VERSION beside this script"
}

cmd_help() {
    cat <<EOF
Usage: $PROG <command>

Commands:
  install [--roles <list>] [--fresh-only | --update-only] [--no-service] [--force]
                               Install this package for the current user; --roles daemon (the default), backend or daemon,backend
  roles                        The roles of this host and their services
  roles set <list> [--force]   Start the roles added and stop the roles left out (their data stays)
  status                       The service, and what the running daemon answers (version, protocol, active runs)
  start | stop | restart       Control the service (systemd user unit, or background process without systemd)
  logs [-f] [-n <lines>]       The daemon's log (journalctl --user -u clowdy-daemon, or <data>/logs/daemon.log)
  run                          Run the daemon in the foreground, under your own supervisor
  auto-update status | on | off
                               Read or change automatic updates for a managed execution device
  upgrade <tarball> [--force] [--sha256 <hex>] [--allow-unverified-package]
                               Install a newer package beside this one and switch to it, with database backups first;
                               refused (exit 3) while runs are active, or when health is unknown; with the backend role an
                               older package is refused unless --force (use rollback)
  rollback [--restore-backup] [--force]
                               Switch back to the previous release; refused when the newer one upgraded the backend database.
                               --restore-backup also puts back the daemon's database, and the backend's when it was upgraded,
                               as they were before the upgrade: what was written since is kept only in before-rollback-*.db copies
  backup [<file>]              A consistent copy of the database, while the daemon runs
  uninstall [--purge --yes]    Remove the services and the releases; --purge also removes the daemon's and the backend's data
  --version                    The version of this package

The backend role (the collaboration backend: accounts, Organizations, Spaces, tasks, machine pairing):
  backend status | start | stop | restart | run | logs [-f] [-n <lines>] | backup [<file>]
  backend admin <command>      The backend's administrative CLI, signed in as the backend's administrator:
                               users, user-create <name>, user-disable <user>, user-enable <user>, credential-reset <user>,
                               teams, org-create <name> <admin user>, memberships <org>,
                               member-set <org> <user> <admin|member> [all|<space>,<space>...], member-remove <org> <user>,
                               audit [<org>], pairing-create <user>, machines, machine-remove <machine>

The daemon's machine connection (pairs this host with backends, as an execution machine):
  pair [--code <code>] [--remote-access] [--url <url>] [--name <name>] [--ca <pem>]
                               Pair with a code, or authorize via browser and print an XXXX-XXXX pairing code
  remote [--url <url>] [--name <name>] [--ca <pem>]
                               Alias for `pair` without --code
  machine pair | remote | memberships | leave <backend> | link <project> <backend> <space> | unlink <project>
  machine client-trust <backend> [request]
                               List pending client confirmations, or show the code for the selected request

Commands without a role name (start, stop, restart, logs, run, backup) act on the daemon.

Exit codes: 0 done, 1 failed, 2 usage, 3 refused because runs are active, 4 the new version did not start and the old one was put back
(with the backend's pre-upgrade database when the new one had upgraded it), 5 the old version did not start either,
6 required host packages could not be installed.

Files: releases under $SERVER_DIR
       roles: $(roles_get)
       data in $(data_dir); backend data in $(backend_data_dir)
       settings in $ENV_FILE and $BACKEND_ENV_FILE (read at every start)
EOF
}

# Run by the unit before every start.
cmd_prepare_data() {
    secure_data_dir
}

cmd_print_unit() {
    ctl unit "$HOME" "$SERVER_DIR" "$ENV_FILE"
}

run_apt() {
    if [ "$(id -u)" = 0 ]; then
        DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get "$@" </dev/null
    else
        DEBIAN_FRONTEND=noninteractive sudo -n /usr/bin/apt-get "$@" </dev/null
    fi
}

apt_package_installed() {
    [ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null)" = installed ]
}

ensure_host_dependencies() {
    local roles="$1" distro
    distro=$(env_file_get ID /etc/os-release)
    case $distro in
    debian | ubuntu) ;;
    *)
        case " $roles " in
        *" daemon "*) command -v git >/dev/null 2>&1 || warn 'install Git using the host package manager for projects and worktrees' ;;
        esac
        return 0
        ;;
    esac

    set --
    apt_package_installed ca-certificates || set -- "$@" ca-certificates
    case " $roles " in
    *" daemon "*)
        command -v git >/dev/null 2>&1 || set -- "$@" git
        command -v ssh >/dev/null 2>&1 || set -- "$@" openssh-client
        command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || set -- "$@" curl
        apt_package_installed libatomic1 || set -- "$@" libatomic1
        ;;
    esac
    [ "$#" -gt 0 ] || return 0

    say "Installing required host packages: $*"
    if ! run_apt update || ! run_apt install -y --no-install-recommends --no-remove "$@"; then
        printf '%s: install required packages with: sudo apt-get update && sudo apt-get install %s\n' "$PROG" "$*" >&2
        exit "$EXIT_HOST_DEPENDENCIES"
    fi
}

# Installs the package this script belongs to. With nothing installed yet that is a fresh install; with another version current it is an upgrade
# (backup, active-run check, health check, roll back on failure), so one command serves both.
cmd_install() {
    local force=0 no_service=0 fresh_only=0 update_only=0 version current comparison roles='' roles_given=0
    while [ $# -gt 0 ]; do
        case $1 in
        --force) force=1 ;;
        --no-service) no_service=1 ;;
        --fresh-only) fresh_only=1 ;;
        --update-only) update_only=1 ;;
        --roles)
            [ $# -ge 2 ] || usage_error 'install: --roles needs a list: daemon, backend or daemon,backend'
            roles=$(normalize_roles "$2")
            roles_given=1
            shift
            ;;
        *) usage_error "install: unknown option $1" ;;
        esac
        shift
    done
    check_release_dir "$RELEASE_DIR"
    [ "$fresh_only" != 1 ] || [ "$force" != 1 ] || usage_error 'install: --fresh-only cannot be combined with --force'
    [ "$update_only" != 1 ] || { [ "$fresh_only" != 1 ] && [ "$force" != 1 ]; } || usage_error 'install: --update-only cannot be combined with --fresh-only or --force'
    acquire_lock
    [ -n "$roles" ] || roles=$(roles_get)
    [ "$fresh_only" != 1 ] || assert_fresh_install "$no_service" "$roles"
    version=$(cat "$RELEASE_DIR/VERSION")
    current=$(current_version || true)
    # The roles of an installation change with `roles set`, which stops what is left out; an install or upgrade keeps them.
    if [ "$roles_given" = 1 ] && [ -n "$current" ] && [ "$roles" != "$(roles_get)" ]; then
        die "this host runs the $(roles_get) role(s) already: change them with \`$PROG roles set $(printf '%s' "$roles" | tr ' ' ',')\`"
    fi
    if [ "$update_only" = 1 ]; then
        [ -n "$current" ] && [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = "releases/$current" ] &&
            [ -f "$SERVER_DIR/releases/$current/VERSION" ] && [ "$(cat "$SERVER_DIR/releases/$current/VERSION")" = "$current" ] ||
            die 'update refused: current installation is missing or unknown'
        comparison=$(ctl compare-versions "$current" "$version") || die 'update refused: versions must be numeric'
        [ "$comparison" != 1 ] || die 'update refused: installed version is newer than this package'
        [ "$comparison" != 0 ] || { say "Clowdy server $current is installed and current already"; return 0; }
    fi
    if [ -n "$current" ] && [ "$current" = "$version" ]; then
        say "Clowdy server $current is installed and current already"
        return 0
    fi
    if [ -n "$current" ] && [ "$current" != "$version" ] && [ -d "$SERVER_DIR/releases/$current" ]; then
        say "Clowdy server $current is installed: upgrading to $version"
        upgrade_from_dir "$RELEASE_DIR" "$force"
        return
    fi

    ensure_host_dependencies "$roles"
    case " $roles " in
    *" daemon "*)
        [ "$(id -u)" != 0 ] ||
            warn "installing as root, so agents get full control of this host: a regular user with sudo rights is recommended. To switch, run \`$PROG uninstall\` and install again from that user"
        ;;
    esac
    say "Installing Clowdy server $version for $(id -un)"
    place_release "$RELEASE_DIR" "$version"
    switch_current "$version"
    mkdir -p "$BIN_DIR"
    ln -sfn "$SERVER_DIR/current/bin/clowdy-server" "$BIN_DIR/clowdy-server"
    say "command:    $BIN_DIR/clowdy-server"
    case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) warn "$BIN_DIR is not on the PATH of this shell: open a new login (or add it to your shell profile) to run \`$PROG\` by name, or run $BIN_DIR/$PROG status" ;;
    esac
    roles_set "$roles"
    say "roles:      $roles"
    if [ -z "$current" ] && [ "$no_service" = 0 ] && [ "$roles" = daemon ] && [ -f "$RELEASE_DIR/RELEASE-SOURCE.json" ] &&
        [ ! -e "$SERVER_DIR/auto-update" ] && [ "$(ctl auto-update-setting "$SERVER_DIR")" = off ]; then
        ctl auto-update-setting "$SERVER_DIR" on >/dev/null
    fi
    case " $roles " in
    *" daemon "*)
        write_env_template
        say "settings:   $ENV_FILE"
        secure_data_dir
        ;;
    esac
    case " $roles " in
    *" backend "*)
        write_backend_env_template
        say "settings:   $BACKEND_ENV_FILE (backend)"
        secure_backend_data_dir
        ;;
    esac

    if [ "$no_service" = 1 ]; then
        case " $roles " in *" daemon "*) say "Run the daemon in the foreground with:  $BIN_DIR/clowdy-server run" ;; esac
        case " $roles " in *" backend "*) say "Run the backend in the foreground with:  $BIN_DIR/clowdy-server backend run" ;; esac
        return 0
    fi

    start_roles "$roles" "$RELEASE_DIR"
}

report_healthy() {
    say "daemon:     healthy, pid $(health_value pid), listening on 127.0.0.1:$(health_value port), protocol $(health_value protocol), version $(health_value version)"
    say "data:       $(data_dir)"
}

cmd_status() {
    local current previous state enabled linger failed=0 healthy=0
    current=$(current_version || true)
    previous=$(state_get previous)
    say "Clowdy server ${current:-$(cat "$RELEASE_DIR/VERSION" 2>/dev/null || echo unknown)}  (linux-$(host_arch))"
    say "install:  $SERVER_DIR${previous:+  (previous release: $previous)}"
    say "roles:    $(roles_get)"
    if has_role backend; then
        backend_status || failed=1
    fi
    has_role daemon || return "$failed"
    say "data:     $(data_dir)"
    if read_health; then
        healthy=1
    fi
    if have_systemd; then
        state=$(sc is-active "$UNIT" 2>/dev/null || true)
        enabled=$(sc is-enabled "$UNIT" 2>/dev/null || true)
        linger=$(loginctl show-user "$(id -un)" -p Linger 2>/dev/null | sed 's/^Linger=//' || true)
        say "service:  ${state:-unknown}, ${enabled:-not installed}, lingering ${linger:-unknown}"
    elif [ "$healthy" = 1 ]; then
        say "service:  background process (no systemd user manager)"
    else
        say "service:  no systemd user manager here"
    fi
    if [ "$healthy" = 1 ]; then
        say "daemon:   healthy"
        say "  pid $(health_value pid), port $(health_value port) (127.0.0.1), protocol $(health_value protocol), version $(health_value version)"
        say "  started $(health_value started), active runs $(health_value activeRuns)"
    else
        say "daemon:   not answering ($(describe_wait_failure))"
        return 1
    fi
    return "$failed"
}

# The backend's lines of `status`, and of `backend status`; false when it does not answer.
backend_status() {
    local state enabled healthy=0
    say "backend data: $(backend_data_dir)"
    if read_backend_health; then
        healthy=1
    fi
    if have_systemd; then
        state=$(sc is-active "$BACKEND_UNIT" 2>/dev/null || true)
        enabled=$(sc is-enabled "$BACKEND_UNIT" 2>/dev/null || true)
        say "backend service: ${state:-unknown}, ${enabled:-not installed}"
    elif [ "$healthy" = 1 ]; then
        say "backend service: background process (no systemd user manager)"
    else
        say "backend service: no systemd user manager here"
    fi
    if [ "$healthy" = 1 ]; then
        say "backend:  healthy, pid $(backend_value pid), $(backend_value url), id $(backend_value backendId)"
    else
        say "backend:  not answering ($(describe_backend_failure))"
        return 1
    fi
}

warn_active_runs() {
    if read_health && [ "$(health_value activeRuns)" -gt 0 ] 2>/dev/null; then
        warn "$(health_value activeRuns) run(s) are active and will be interrupted"
    fi
}

cmd_start() {
    need_daemon_role
    [ ! -L "$SERVER_DIR/current" ] || acquire_lock
    if have_systemd; then
        sc_start start || die "could not start $UNIT (is it installed? run \`$PROG install\`)"
    else
        if read_health; then
            report_healthy
            return 0
        fi
        start_daemon_bg || die "could not start the daemon (see: $PROG logs)"
    fi
    if wait_healthy "$HEALTH_WAIT"; then
        report_healthy
    else
        warn "the daemon did not answer within ${HEALTH_WAIT}s ($(describe_wait_failure)); see: $PROG logs"
        exit 1
    fi
}

cmd_stop() {
    need_daemon_role
    [ ! -L "$SERVER_DIR/current" ] || acquire_lock
    warn_active_runs
    if have_systemd; then
        sc stop "$UNIT"
    else
        stop_daemon_bg || die "could not stop the daemon process (pid $(health_value pid))"
    fi
    say "stopped"
}

cmd_restart() {
    local old_pid=''
    need_daemon_role
    [ ! -L "$SERVER_DIR/current" ] || acquire_lock
    warn_active_runs
    old_pid=$(health_value pid)
    if have_systemd; then
        sc_start restart || die "could not restart $UNIT"
    else
        stop_daemon_bg || die "could not stop the daemon process (pid $old_pid)"
        start_daemon_bg || die "could not start the daemon (see: $PROG logs)"
    fi
    if wait_healthy "$HEALTH_WAIT" "" "$old_pid"; then
        report_healthy
    else
        warn "the daemon did not answer within ${HEALTH_WAIT}s ($(describe_wait_failure)); see: $PROG logs"
        exit 1
    fi
}

cmd_logs() {
    local follow=0 lines=200 log_file
    while [ $# -gt 0 ]; do
        case $1 in
        -f | --follow) follow=1 ;;
        -n)
            [ $# -ge 2 ] || usage_error 'logs: -n needs a number'
            lines=$2
            shift
            ;;
        *) usage_error "logs: unknown option $1" ;;
        esac
        shift
    done
    case $lines in '' | *[!0-9]*) usage_error 'logs: -n needs a number' ;; esac
    if have_systemd; then
        command -v journalctl >/dev/null 2>&1 || die 'journalctl is missing'
        if [ "$follow" = 1 ]; then
            exec journalctl --user -u "$UNIT" -n "$lines" -f
        fi
        journalctl --user -u "$UNIT" -n "$lines" --no-pager
        return
    fi
    log_file=$(daemon_log_file)
    [ -f "$log_file" ] || die "no log file yet at $log_file"
    if [ "$follow" = 1 ]; then
        exec tail -n "$lines" -f "$log_file"
    fi
    tail -n "$lines" "$log_file"
}

# The daemon in this process, with the environment the unit gives it. For a container, a host without systemd, or a supervisor of your own.
cmd_run() {
    local current_dir
    [ $# -eq 0 ] || usage_error 'run takes no arguments'
    need_daemon_role
    check_release_dir "$RELEASE_DIR"
    if service_active; then
        die "the service is running: stop it first (\`$PROG stop\`), or use \`$PROG status\`"
    fi
    current_dir=$RELEASE_DIR
    CLOWDY_SYSTEM_SKILLS_DIR=$current_dir/system-skills
    CLOWDY_RG=$current_dir/rg
    CLOWDY_RTK=$current_dir/rtk-bin/rtk
    PATH=$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.npm-global/bin:$HOME/.claude/local:$PATH
    export CLOWDY_SYSTEM_SKILLS_DIR CLOWDY_RG CLOWDY_RTK PATH
    load_env_file
    unset CLOWDY_SERVER_DIR CLOWDY_SERVER_BACKGROUND
    exec "$BUN" "$current_dir/daemon/main.js"
}

cmd_backup() {
    local dest dir
    [ $# -le 1 ] || usage_error 'backup takes one file name at most'
    need_daemon_role
    dir=$(data_dir)
    dest=${1:-$dir/backups/manual-$(cat "$RELEASE_DIR/VERSION")-$(date -u +%Y%m%dT%H%M%SZ).db}
    ctl backup "$dir" "$dest" || exit 1
    say "$dest"
}

# ---- the backend role ---------------------------------------------------------------------------------------------------------------------------

need_backend_role() {
    has_role backend || die "the backend is not one of this host's roles ($(roles_get)): \`$PROG roles set $(roles_get | tr ' ' ','),backend\` adds it"
}

cmd_backend() {
    local sub="${1:-}" old_pid='' dest dir follow=0 lines=200 log_file
    [ $# -eq 0 ] || shift
    case $sub in
    prepare-data)
        secure_backend_data_dir
        return
        ;;
    print-unit)
        ctl backend-unit "$HOME" "$SERVER_DIR" "$BACKEND_ENV_FILE"
        return
        ;;
    '' | help) usage_error 'backend needs a command: status, start, stop, restart, logs, run, backup, admin' ;;
    esac
    need_backend_role
    case $sub in
    status)
        backend_status
        ;;
    start)
        if have_systemd; then
            sc_start start "$BACKEND_UNIT" || die "could not start $BACKEND_UNIT (is it installed? run \`$PROG roles\`)"
        else
            if read_backend_health; then
                report_backend_healthy
                return 0
            fi
            start_backend_bg || die "could not start the backend (see: $PROG backend logs)"
        fi
        if wait_backend_healthy "$HEALTH_WAIT"; then
            report_backend_healthy
        else
            warn "the backend did not answer within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
            exit 1
        fi
        ;;
    stop)
        if have_systemd; then
            sc stop "$BACKEND_UNIT"
        else
            stop_backend_bg || die "could not stop the backend process (pid $(backend_value pid))"
        fi
        say "stopped; paired machines reconnect when it starts again"
        ;;
    restart)
        if read_backend_health; then
            old_pid=$(backend_value pid)
        fi
        if have_systemd; then
            sc_start restart "$BACKEND_UNIT" || die "could not restart $BACKEND_UNIT"
        else
            stop_backend_bg || die "could not stop the backend process (pid $old_pid)"
            start_backend_bg || die "could not start the backend (see: $PROG backend logs)"
        fi
        if wait_backend_healthy "$HEALTH_WAIT" "$old_pid"; then
            report_backend_healthy
        else
            warn "the backend did not answer within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
            exit 1
        fi
        ;;
    logs)
        while [ $# -gt 0 ]; do
            case $1 in
            -f | --follow) follow=1 ;;
            -n)
                [ $# -ge 2 ] || usage_error 'backend logs: -n needs a number'
                lines=$2
                shift
                ;;
            *) usage_error "backend logs: unknown option $1" ;;
            esac
            shift
        done
        case $lines in '' | *[!0-9]*) usage_error 'backend logs: -n needs a number' ;; esac
        if have_systemd; then
            command -v journalctl >/dev/null 2>&1 || die 'journalctl is missing'
            [ "$follow" = 0 ] || exec journalctl --user -u "$BACKEND_UNIT" -n "$lines" -f
            journalctl --user -u "$BACKEND_UNIT" -n "$lines" --no-pager
        else
            log_file=$(backend_log_file)
            [ -f "$log_file" ] || die "no log file yet at $log_file"
            [ "$follow" = 0 ] || exec tail -n "$lines" -f "$log_file"
            tail -n "$lines" "$log_file"
        fi
        ;;
    run)
        [ $# -eq 0 ] || usage_error 'backend run takes no arguments'
        check_release_dir "$RELEASE_DIR"
        ! backend_active || die "the backend service is running: stop it first (\`$PROG backend stop\`)"
        CLOWDY_BACKEND_DATA_DIR=$(backend_data_dir)
        export CLOWDY_BACKEND_DATA_DIR
        load_env_file "$BACKEND_ENV_FILE"
        secure_backend_data_dir
        exec "$BUN" "$RELEASE_DIR/daemon/backend.js"
        ;;
    backup)
        [ $# -le 1 ] || usage_error 'backend backup takes one file name at most'
        ! backend_uses_postgres || die 'Use a PostgreSQL database backup for this backend'
        dir=$(backend_data_dir)
        dest=${1:-$dir/backups/manual-$(cat "$RELEASE_DIR/VERSION")-$(date -u +%Y%m%dT%H%M%SZ).db}
        ctl backup "$dir" "$dest" --file backend.sqlite || exit 1
        say "$dest"
        ;;
    admin)
        # The administrative CLI signs in with the credential the backend wrote into its own folder; it never opens the database.
        CLOWDY_BACKEND_DATA_DIR=$(backend_data_dir)
        export CLOWDY_BACKEND_DATA_DIR
        dir=$(env_file_get CLOWDY_BACKEND_CA "$BACKEND_ENV_FILE")
        if [ -n "$dir" ]; then
            CLOWDY_BACKEND_CA=$dir
            export CLOWDY_BACKEND_CA
        fi
        exec "$BUN" "$RELEASE_DIR/daemon/backend-admin.js" "$@"
        ;;
    *) usage_error "unknown backend command: $sub" ;;
    esac
}

# Pairs this host's daemon with backends and links its projects to Spaces (`src/backend/worker/cli.ts`), on the daemon's data folder; the
# running daemon picks a change up within seconds.
cmd_machine() {
    [ $# -gt 0 ] || usage_error 'machine needs a command: pair [--code <code>] [--url <url>] [--name <name>] [--ca <pem>], remote [--url <url>] [--name <name>] [--ca <pem>], memberships, client-trust <backend> [request], leave <backend>, link <project> <backend> <space>, unlink <project>'
    need_daemon_role
    CLOWDY_DATA_DIR=$(data_dir)
    export CLOWDY_DATA_DIR
    exec "$BUN" "$RELEASE_DIR/daemon/machine.js" "$@"
}

# Pairs this host with a backend, either directly with --code or via browser consent.
cmd_pair() {
    cmd_machine pair "$@"
}

# Authorizes this host via the browser consent flow, pairs it with the backend, enables remote control, and prints an XXXX-XXXX code.
cmd_remote() {
    cmd_machine remote "$@"
}

# `roles` lists the roles and their services; `roles set <list>` starts the roles it adds and stops and disables those it leaves out. Data
# and settings of a role that is left out stay where they are.
cmd_roles() {
    local sub="${1:-}" force=0 wanted current added='' removed='' role
    if [ -z "$sub" ]; then
        say "$(roles_get)"
        if have_systemd; then
            say "daemon service:  $(sc is-active "$UNIT" 2>/dev/null || true), $(sc is-enabled "$UNIT" 2>/dev/null || echo not installed)"
            say "backend service: $(sc is-active "$BACKEND_UNIT" 2>/dev/null || true), $(sc is-enabled "$BACKEND_UNIT" 2>/dev/null || echo not installed)"
        else
            if read_health; then
                say "daemon service:  background process (no systemd user manager)"
            else
                say "daemon service:  no systemd user manager here"
            fi
            if read_backend_health; then
                say "backend service: background process (no systemd user manager)"
            else
                say "backend service: no systemd user manager here"
            fi
        fi
        return 0
    fi
    [ "$sub" = set ] || usage_error "unknown roles command: $sub"
    shift
    [ $# -ge 1 ] || usage_error 'roles set needs a list: daemon, backend or daemon,backend'
    wanted=$(normalize_roles "$1")
    shift
    while [ $# -gt 0 ]; do
        case $1 in
        --force) force=1 ;;
        *) usage_error "roles set: unknown option $1" ;;
        esac
        shift
    done
    [ -n "$(current_version || true)" ] || die 'nothing is installed: unpack the package and run its install.sh'
    acquire_lock
    current=$(roles_get)
    for role in daemon backend; do
        case " $wanted " in
        *" $role "*) case " $current " in *" $role "*) ;; *) added="$added $role" ;; esac ;;
        *) case " $current " in *" $role "*) removed="$removed $role" ;; esac ;;
        esac
    done
    if [ -z "$added$removed" ]; then
        say "roles:      $current (unchanged)"
        return 0
    fi
    case " $removed " in *" daemon "*) refuse_active_runs "$force" 'removing the daemon role' ;; esac
    [ -z "$added" ] || ensure_host_dependencies "$added"
    for role in $removed; do
        if have_systemd; then
            if [ "$role" = daemon ]; then
                sc disable --now "$UNIT" >/dev/null 2>&1 || true
                rm -f "$UNIT_DIR/$UNIT"
            else
                sc disable --now "$BACKEND_UNIT" >/dev/null 2>&1 || true
                rm -f "$UNIT_DIR/$BACKEND_UNIT"
            fi
        else
            if [ "$role" = daemon ]; then
                stop_daemon_bg || warn "could not stop the daemon process"
                rm -f "$UNIT_DIR/$UNIT"
            else
                stop_backend_bg || warn "could not stop the backend process"
                rm -f "$UNIT_DIR/$BACKEND_UNIT"
            fi
        fi
        say "stopped:    the $role role (its data and settings stay)"
    done
    if have_systemd && [ -n "$removed" ]; then
        sc daemon-reload
    fi
    roles_set "$wanted"
    say "roles:      $wanted"
    case " $added " in *" daemon "*) write_env_template; secure_data_dir ;; esac
    case " $added " in *" backend "*) write_backend_env_template; secure_backend_data_dir ;; esac
    if [ -z "$added" ]; then
        return 0
    fi
    # shellcheck disable=SC2086
    start_roles "$(normalize_roles "$(printf '%s ' $added)")" "$SERVER_DIR/current"
}

# Unpacks `tarball` beside the installed releases and upgrades to it.
cmd_upgrade() {
    local tarball='' force=0 sha='' unverified=0
    while [ $# -gt 0 ]; do
        case $1 in
        --force) force=1 ;;
        --allow-unverified-package) unverified=1 ;;
        --sha256)
            [ $# -ge 2 ] || usage_error 'upgrade: --sha256 needs a value'
            sha=$2
            shift
            ;;
        -*) usage_error "upgrade: unknown option $1" ;;
        *)
            [ -z "$tarball" ] || usage_error 'upgrade takes one tarball'
            tarball=$1
            ;;
        esac
        shift
    done
    [ -n "$tarball" ] || usage_error 'upgrade needs the package: upgrade <clowdy-server-...tar.gz>'
    [ -f "$tarball" ] || die "no such file: $tarball"
    [ -n "$(current_version || true)" ] || die "nothing is installed: unpack the package and run its install.sh"

    acquire_lock
    verify_checksum "$tarball" "$sha" "$unverified"

    unpack_upgrade "$tarball"
    upgrade_from_dir "$UNPACKED" "$force"
}

unpack_upgrade() {
    local tarball="$1"

    mkdir -p "$SERVER_DIR/releases"
    STAGING=$(mktemp -d "$SERVER_DIR/releases/.staging-unpack-XXXXXX")
    trap cleanup EXIT
    # From standard input: a file name with a colon in it would be a remote host to tar.
    tar -xzf - -C "$STAGING" <"$tarball" || die "could not unpack $tarball: it is not a package of this server, or the disk is full (tar's message is above)"
    set -- "$STAGING"/*/
    [ $# -eq 1 ] && [ -d "$1" ] || die "$tarball does not hold one package folder"
    UNPACKED=${1%/}
}

# Only restart the daemon controlled by this service or the detached launcher. An inactive or externally supervised daemon stays alone.
auto_update_idle() {
    local current="$1" background_pid="$2" manual="${3:-0}" managed_pid runs allow_busy="${4:-0}"
    if ! read_health; then
        [ "$manual" = 0 ] || die 'could not read the daemon health'
        return 1
    fi
    runs=$(health_value activeRuns)
    if [ "$manual" = 1 ] && [ "${runs:-0}" -gt 0 ] 2>/dev/null; then
        refuse_runs "$runs" upgrade
    fi
    if [ "$(health_value version)" != "$current" ] || { [ "$allow_busy" = 0 ] && [ "$runs" != 0 ]; }; then
        [ "$manual" = 0 ] || die 'the running daemon does not match the installed release or did not report its active runs'
        return 1
    fi
    if have_systemd; then
        if ! service_active; then
            [ "$manual" = 0 ] || die 'the managed daemon service is not running'
            return 1
        fi
        managed_pid=$(sc show "$UNIT" --value --property=MainPID)
    else
        managed_pid=$background_pid
    fi
    if [ -z "$managed_pid" ] || [ "$managed_pid" != "$(health_value pid)" ]; then
        [ "$manual" = 0 ] || die 'the running daemon is not managed by this installation'
        return 1
    fi
    return 0
}

AUTO_UPGRADE=0
MANUAL_UPGRADE=0
AUTO_BACKGROUND_PID=
# The channel the running automatic update was found on.
AUTO_CHANNEL=

# Automatic updates are on, and the owner has not chosen another channel since this one was found.
auto_update_wanted() {
    [ "$(ctl auto-update-setting "$SERVER_DIR")" = on ] && [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ]
}

skip_automatic_release() {
    local version="$1" skipped
    case $version in '' | *[!0-9]*) return 0 ;; esac
    skipped=$(state_get auto_update_skipped)
    [ "$version" -le "${skipped:-0}" ] 2>/dev/null || state_set auto_update_skipped "$version"
}

auto_update_floor() {
    local skipped previous
    skipped=$(state_get auto_update_skipped)
    previous=$(state_get previous)
    if [ "$previous" -gt "${skipped:-0}" ] 2>/dev/null; then
        printf '%s' "$previous"
    else
        printf '%s' "${skipped:-0}"
    fi
}

cmd_auto_update() {
    local action="${1:-}" background_pid="${2:-}" current update version protocol
    case $action in
    status | on | off)
        [ $# -eq 1 ] || usage_error "auto-update $action takes no arguments"
        if [ "$action" = status ]; then
            ctl auto-update-setting "$SERVER_DIR"
        else
            ctl auto-update-setting "$SERVER_DIR" "$action"
        fi
        ;;
    setup) setup_auto_update_timer ;;
    check)
        acquire_update_worker || return 0
        # A persisted manual request also resumes when periodic installation has been switched off.
        if [ -f "$SERVER_DIR/server-update-pending.json" ]; then
            version=$(ctl server-update-pending "$SERVER_DIR" get version)
            update=$(ctl server-update-pending "$SERVER_DIR" get id)
            cmd_server_update "$version" "$update" "$background_pid"
            return
        fi
        [ "$(ctl auto-update-setting "$SERVER_DIR")" = on ] || return 0
        current=$(current_version)
        auto_update_idle "$current" "$background_pid" 0 1 || return 0
        update=$(ctl server-update-discover "$SERVER_DIR" "$(host_arch)" "$current" "$(auto_update_floor)" --plain)
        [ -n "$update" ] || return 0
        version=${update% *}
        cmd_server_update "$version" "auto-$(date +%s)-$$" "$background_pid" 1
        ;;
    *) usage_error 'auto-update takes status, on, off or check' ;;
    esac
}

# Preparation and idle waiting have a separate worker lock, never the installation lock.
acquire_update_worker() {
    [ "$UPDATE_WORKER_LOCKED" = 0 ] || return 0
    command -v flock >/dev/null 2>&1 || die 'server updates require flock'
    check_fresh_path "$SERVER_DIR"
    [ ! -L "$SERVER_DIR" ] && [ ! -L "$SERVER_DIR/.server-update-worker.lock" ] || die 'invalid update worker lock'
    exec 8>>"$SERVER_DIR/.server-update-worker.lock"
    flock -n 8 || return 1
    UPDATE_WORKER_LOCKED=1
}

update_phase() {
    UPDATE_PHASE=$1
    ctl server-update-state "$SERVER_DIR" "$MANUAL_UPDATE_ID" "$MANUAL_UPDATE_VERSION" running "$$" "$1"
}

# Recovery claims and terminalization share the worker lock with all update entry points.
cmd_server_update_recover() {
    [ $# -eq 1 ] || usage_error 'server-update-recover requires an operation identifier'
    acquire_update_worker || return "$EXIT_ACTIVE_RUNS"
    ctl server-update-recovery "$SERVER_DIR" "$1"
}

# Accept requests under the worker lock too, so discovery cannot overwrite a periodic request that just started.
cmd_server_update_request() {
    [ $# -eq 4 ] || usage_error 'server-update-request requires version, operation, installed version and channel'
    acquire_update_worker || return "$EXIT_ACTIVE_RUNS"
    ctl server-update-request "$SERVER_DIR" "$@"
}

# Explicit and periodic requests share one durable verified archive and the existing upgrade/rollback path.
cmd_server_update() {
    local selected="${1:-}" operation="${2:-}" background_pid="${3:-}" automatic="${4:-0}" current update version protocol channel code
    case $selected in '' | *[!0-9]*) usage_error 'server-update requires a numeric version' ;; esac
    case $operation in '' | *[!A-Za-z0-9-]*) usage_error 'server-update requires an operation identifier' ;; esac
    [ $# -eq 3 ] || [ $# -eq 4 ] || usage_error 'server-update requires version, operation and daemon pid'
    acquire_update_worker || return 0
    exec >> "$SERVER_DIR/server-update-$operation.log" 2>&1
    current=$(current_version)
    channel=$(ctl release-channel "$SERVER_DIR")
    ctl server-update-pending "$SERVER_DIR" begin "$operation" "$selected" "$automatic" "$current" "$channel" || return 0
    MANUAL_UPDATE_ID=$operation
    MANUAL_UPDATE_VERSION=$selected
    DEFERRED_UPDATE=1
    trap cleanup EXIT
    trap 'exit 143' TERM INT
    update_phase preparing
    ctl server-update-pending "$SERVER_DIR" attempt || die 'the server updater exhausted its recovery attempts'
    current=$(ctl server-update-pending "$SERVER_DIR" get installedVersion)
    AUTO_CHANNEL=$(ctl server-update-pending "$SERVER_DIR" get channel)
    automatic=$(ctl server-update-pending "$SERVER_DIR" get automatic)
    AUTO_UPGRADE=1
    MANUAL_UPGRADE=1
    [ "$automatic" != true ] || MANUAL_UPGRADE=0
    AUTO_BACKGROUND_PID=$background_pid
    [ "$(current_version)" = "$current" ] || die 'the installed release changed while the update was pending'
    [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ] || die 'the release channel changed while the update was pending'
    [ "$automatic" != true ] || auto_update_wanted || die 'automatic updates were switched off'
    protocol=$(ctl server-update-pending "$SERVER_DIR" get protocol)
    UPDATE_DOWNLOAD=$SERVER_DIR/.server-update-package
    [ ! -L "$UPDATE_DOWNLOAD" ] || die 'the prepared update path is a link'
    mkdir -p "$UPDATE_DOWNLOAD"
    if [ -z "$protocol" ]; then
        # Only an interrupted, incomplete transfer is discarded. Completed preparation is reused after restart.
        rm -f "$UPDATE_DOWNLOAD/package.tar.gz" "$UPDATE_DOWNLOAD/package.tar.gz.manifest"
        say "Downloading and verifying server release $selected"
        update=$(ctl auto-update-download "$SERVER_DIR" "$(host_arch)" "$current" 0 "$UPDATE_DOWNLOAD/package.tar.gz" "$selected") ||
            die 'could not verify the selected server update'
        [ -n "$update" ] || die 'the selected server update is no longer available'
        version=${update% *}
        protocol=${update#* }
        [ "$version" = "$selected" ] || die 'the advertised update changed'
        ctl server-update-pending "$SERVER_DIR" ready "$protocol"
    fi
    ctl server-update-verify "$SERVER_DIR" "$(host_arch)" "$UPDATE_DOWNLOAD/package.tar.gz" "$selected" "$protocol"
    update_phase waiting-for-idle
    say "Server release $selected is verified and waiting for this device to become idle"
    while :; do
        [ "$(current_version)" = "$current" ] || die 'the installed release changed while the update was pending'
        [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ] || die 'the release channel changed while the update was pending'
        [ "$automatic" != true ] || auto_update_wanted || die 'automatic updates were switched off'
        [ "$automatic" != true ] || [ "$selected" -gt "$(auto_update_floor)" ] || die 'the automatic release is no longer eligible'
        if ! have_systemd; then
            AUTO_BACKGROUND_PID=$(ctl server-background-pid "$SERVER_DIR" "$(data_dir)" || true)
        fi
        if auto_update_idle "$current" "$AUTO_BACKGROUND_PID" && acquire_lock; then
            # Verify under the installation lock too. Neither a newer installation nor a changed policy may be overwritten.
            [ "$(current_version)" = "$current" ] || die 'the installed release changed while the update was pending'
            [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ] || die 'the release channel changed while the update was pending'
            [ "$automatic" != true ] || auto_update_wanted || die 'automatic updates were switched off'
            ctl server-update-verify "$SERVER_DIR" "$(host_arch)" "$UPDATE_DOWNLOAD/package.tar.gz" "$selected" "$protocol"
            [ "$(current_version)" = "$current" ] || die 'the installed release changed while the update was pending'
            [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ] || die 'the release channel changed while the update was pending'
            [ "$automatic" != true ] || auto_update_wanted || die 'automatic updates were switched off'
            [ "$automatic" != true ] || [ "$selected" -gt "$(auto_update_floor)" ] || die 'the automatic release is no longer eligible'
            # Health is only a preliminary check. This local reservation also covers workflows, Autopilot, and Git writes.
            code=0
            if auto_update_idle "$current" "$AUTO_BACKGROUND_PID"; then
                ctl prepare-auto-update "$SERVER_DIR" "$(data_dir)" "$(health_value pid)" "$$" || code=$?
            else
                code=$EXIT_ACTIVE_RUNS
            fi
            case $code in
            0)
                RESERVED_DAEMON_PID=$(health_value pid)
                update_phase activating
                unpack_upgrade "$UPDATE_DOWNLOAD/package.tar.gz"
                [ "$(cat "$UNPACKED/VERSION")" = "$selected" ] && [ "$(cat "$UNPACKED/PROTOCOL")" = "$protocol" ] ||
                    die 'the signed update package has a different version or protocol'
                say "Installing server release $selected"
                upgrade_from_dir "$UNPACKED" 0
                [ "$(current_version)" = "$selected" ] || die 'the selected server update was not installed'
                ctl server-update-state "$SERVER_DIR" "$operation" "$selected" successful
                MANUAL_UPDATE_FINISHED=1
                return 0
                ;;
            "$EXIT_ACTIVE_RUNS") ;;
            *) die 'the daemon could not reserve a restart for the server update' ;;
            esac
            flock -u 9
            exec 9>&-
        fi
        sleep 5
    done
}

# Checks the tarball against `<tarball>.sha256` (sha256sum format) or an explicit hash, when there is one.
verify_checksum() {
    local tarball="$1" given="$2" unverified="${3:-0}" expected actual
    if [ -n "$given" ]; then
        expected=$given
    elif [ -f "$tarball.sha256" ]; then
        expected=$(awk '{print $1; exit}' "$tarball.sha256")
    else
        [ "$unverified" = 1 ] || die "checksum required: provide --sha256 or a .sha256 file; --allow-unverified-package accepts an unverified package"
        warn "installing an unverified package by explicit operator request"
        return 0
    fi
    command -v sha256sum >/dev/null 2>&1 || die 'sha256sum is missing, so the checksum cannot be verified'
    actual=$(sha256sum <"$tarball" | awk '{print $1}')
    [ "$actual" = "$expected" ] || die "checksum mismatch for $tarball: expected $expected, got $actual"
    say "checksum:  verified"
}

# Exit 3 when the daemon reports active runs, unless `force`: stopping it interrupts them. Asked once per command.
ACTIVE_RUNS_CHECKED=0
refuse_active_runs() {
    local force="$1" what="$2" runs
    if [ "$what" = upgrade ]; then
        read_health || die 'upgrade refused: daemon health is unknown; start or inspect the service and retry'
        runs=$(health_value activeRuns)
        case $runs in '' | *[!0-9]*) die 'upgrade refused: daemon health is unknown' ;; esac
        [ "$runs" = 0 ] || refuse_runs "$runs" upgrade
        return 0
    fi
    [ "$ACTIVE_RUNS_CHECKED" = 0 ] || return 0
    ACTIVE_RUNS_CHECKED=1
    read_health || return 0
    runs=$(health_value activeRuns)
    if [ "${runs:-0}" -gt 0 ] 2>/dev/null; then
        if [ "$force" = 1 ]; then
            warn "$runs run(s) are active and will be interrupted (--force)"
        else
            refuse_runs "$runs" "$what"
        fi
    fi
}

refuse_runs() {
    if [ "$2" = upgrade ]; then
        printf '%s: upgrade refused: %s run(s) are active. Wait for them to finish and retry.\n' "$PROG" "$1" >&2
        exit "$EXIT_ACTIVE_RUNS"
    fi
    printf '%s: %s refused: %s run(s) are active, and restarting the daemon would interrupt them.\nWait for them to finish, or run again with --force.\n' "$PROG" "$2" "$1" >&2
    exit "$EXIT_ACTIVE_RUNS"
}

PREVIOUS_BEFORE=
BACKUP_BEFORE=
BACKUP_FROM_BEFORE=
BACKEND_BACKUP_BEFORE=
BACKEND_BACKUP_FROM_BEFORE=
BACKEND_SCHEMA_STATE_BEFORE=
# What a failed upgrade has to put back: which services ran, whether their units were rewritten, whether the backend was stopped for its copy,
# and that copy with the schema version the database had when it was taken.
DAEMON_WAS_ACTIVE=0
BACKEND_WAS_ACTIVE=0
BACKEND_STOPPED=0
BACKEND_RESTARTED=0
BACKEND_UNIT_CHANGED=0
BACKEND_BACKUP=
BACKEND_SCHEMA_BEFORE=

# Before the switch: the backend that was stopped for its copy starts again on the release it ran, the release this attempt placed goes, and
# the command stops with `message`. Nothing else has changed yet.
abort_upgrade() {
    local message="$1" new_ver="$2" placed="$3"
    if [ "$BACKEND_STOPPED" = 1 ]; then
        BACKEND_HELD=
        if have_systemd; then
            sc_start start "$BACKEND_UNIT" || warn "could not start $BACKEND_UNIT again: \`$PROG backend start\`"
        else
            start_backend_bg "$SERVER_DIR/current" || warn "could not start the backend again: \`$PROG backend start\`"
        fi
    fi
    [ "$placed" = 0 ] || rm -rf "$SERVER_DIR/releases/$new_ver"
    die "$message"
}

# The upgrade proper, from an unpacked package: backup, switch, restart, and back again when the new daemon does not come up.
upgrade_from_dir() {
    local src="$1" force="$2" new_ver old_ver old_pid=0 was_active=0 backup_file='' unit_changed=0 data placed
    local daemon_role=0 backend_role=0 postgres_backend=0 backend_data backend_pid='' backend_backup='' prepare_code=0
    check_release_dir "$src"
    new_ver=$(cat "$src/VERSION")
    old_ver=$(current_version)
    if [ "$new_ver" = "$old_ver" ]; then
        say "Clowdy server $new_ver is installed and current already"
        return 0
    fi
    has_role daemon && daemon_role=1
    has_role backend && backend_role=1
    if [ "$backend_role" = 1 ] && backend_uses_postgres; then
        postgres_backend=1
        if [ "$(ctl compare-versions "$old_ver" "$new_ver" 2>/dev/null || true)" = 1 ]; then
            die 'Choose a release compatible with the PostgreSQL backend and restore it through the database recovery procedure'
        fi
        say 'backend:   PostgreSQL backups are managed by the database operator'
    fi
    data=$(data_dir)
    backend_data=$(backend_data_dir)
    # A newer backend may have migrated its database, which an older one refuses: going back is `rollback`, which knows the copy to put back.
    # --force tries anyway; an older backend that refuses the database fails its health check and the upgrade is rolled back, database untouched.
    if [ "$backend_role" = 1 ] && [ "$postgres_backend" = 0 ] && [ "$force" != 1 ] && [ -f "$backend_data/backend.sqlite" ] &&
        [ "$(ctl compare-versions "$old_ver" "$new_ver" 2>/dev/null || true)" = 1 ]; then
        die "$new_ver is older than the installed $old_ver, and an older backend may not open the database $old_ver upgraded: go back with \`$PROG rollback\` (\`rollback --restore-backup\` puts back the copy taken before the upgrade), or run this again with --force to try it, which goes back to $old_ver when the backend refuses the database"
    fi
    if [ "$backend_role" = 1 ] && [ "$postgres_backend" = 0 ] && [ "$force" = 1 ] && [ -f "$backend_data/backend.sqlite" ] && ! backend_wanted &&
        [ "$(ctl compare-versions "$old_ver" "$new_ver" 2>/dev/null || true)" = 1 ]; then
        warn "the backend is stopped, so nothing checks that $new_ver opens its database: if it refuses it at its next start, go back with \`$PROG rollback\`"
    fi
    [ "$daemon_role" = 0 ] || [ "$AUTO_UPGRADE" = 1 ] || refuse_active_runs 0 upgrade
    trap cleanup EXIT

    placed=0
    if [ "$AUTO_UPGRADE" = 0 ]; then
        place_release "$src" "$new_ver"
        placed=$PLACED
    fi
    if [ "$daemon_role" = 1 ] && read_health; then
        old_pid=$(health_value pid)
    fi
    [ "$daemon_role" = 0 ] || ! service_active || was_active=1
    DAEMON_WAS_ACTIVE=$was_active
    BACKEND_WAS_ACTIVE=0
    BACKEND_STOPPED=0
    BACKEND_RESTARTED=0
    BACKEND_UNIT_CHANGED=0
    BACKEND_BACKUP=
    BACKEND_SCHEMA_BEFORE=

    if [ "$AUTO_UPGRADE" = 1 ]; then
        [ "$was_active" = 1 ] && [ "$old_pid" = "$RESERVED_DAEMON_PID" ] || die 'the reserved daemon changed before activation'
    fi

    # A consistent copy of the database before anything changes. A new version may migrate it, and an old one cannot read a migrated database.
    if [ "$daemon_role" = 0 ]; then
        :
    elif [ -f "$data/clowdy.db" ]; then
        backup_file=$(backup_name "$data/backups" pre-upgrade "from-$old_ver")
        if ! ctl backup "$data" "$backup_file"; then
            [ "$placed" = 0 ] || rm -rf "$SERVER_DIR/releases/$new_ver"
            die "the database could not be backed up, so nothing was changed"
        fi
        say "backup:    $backup_file"
    else
        say "backup:    none (no database yet)"
    fi

    [ "$daemon_role" = 0 ] || [ "$AUTO_UPGRADE" = 1 ] || refuse_active_runs 0 upgrade
    if [ "$AUTO_UPGRADE" = 1 ]; then
        # A daemon restart loses its in-memory reservation. Never switch a replacement that could have admitted work.
        auto_update_idle "$old_ver" "$AUTO_BACKGROUND_PID" && [ "$(health_value pid)" = "$RESERVED_DAEMON_PID" ] ||
            die 'the reserved daemon changed or became busy before activation'
        [ "$(current_version)" = "$old_ver" ] || die 'the installed release changed before activation'
        [ "$(ctl release-channel "$SERVER_DIR")" = "$AUTO_CHANNEL" ] || die 'the release channel changed before activation'
        [ "$MANUAL_UPGRADE" = 1 ] || auto_update_wanted || die 'automatic updates were switched off'
        # Move an uncommitted attempt or locally built package aside. Only the freshly verified archive may be activated.
        if [ -e "$SERVER_DIR/releases/$new_ver" ] || [ -L "$SERVER_DIR/releases/$new_ver" ]; then
            mv "$SERVER_DIR/releases/$new_ver" "$STAGING/.superseded"
            SUPERSEDED_VERSION=$new_ver
        fi
        place_release "$src" "$new_ver"
        placed=$PLACED
    fi

    # The backend is stopped before its copy, so the copy is the very database the new release opens: a release that migrates it and then fails
    # gets the copy put back without losing a write. Paired machines reconnect when it is back. A newer release migrates the database at its
    # first start (and writes a copy of its own beside it), so this copy and its schema version are what `rollback --restore-backup` needs.
    if [ "$backend_role" = 1 ]; then
        backend_wanted && BACKEND_WAS_ACTIVE=1
        read_backend_health && backend_pid=$(backend_value pid)
        if [ "$postgres_backend" = 0 ] && [ -f "$backend_data/backend.sqlite" ]; then
            if [ "$BACKEND_WAS_ACTIVE" = 1 ]; then
                BACKEND_STOPPED=1
                BACKEND_HELD=$old_ver
                stop_backend || abort_upgrade "could not stop $BACKEND_UNIT for its backup, so nothing was changed" "$new_ver" "$placed"
                say "backend:   stopped for its backup"
            elif [ -n "$backend_pid" ]; then
                warn "a backend runs outside the service (pid $backend_pid): its copy is taken while it writes, and it keeps running $old_ver until you restart it"
            fi
            BACKEND_SCHEMA_BEFORE=$(ctl schema-version "$backend_data" --file backend.sqlite) ||
                abort_upgrade "the backend database could not be read, so nothing was changed" "$new_ver" "$placed"
            backend_backup=$(backup_name "$backend_data/backups" pre-upgrade "from-$old_ver")
            ctl backup "$backend_data" "$backend_backup" --file backend.sqlite ||
                abort_upgrade "the backend database could not be backed up, so nothing was changed" "$new_ver" "$placed"
            BACKEND_BACKUP=$backend_backup
            say "backup:    $backend_backup (backend, schema $BACKEND_SCHEMA_BEFORE)"
        fi
    fi

    PREVIOUS_BEFORE=$(state_get previous)
    BACKUP_BEFORE=$(state_get backup)
    BACKUP_FROM_BEFORE=$(state_get backup_from)
    BACKEND_BACKUP_BEFORE=$(state_get backend_backup)
    BACKEND_BACKUP_FROM_BEFORE=$(state_get backend_backup_from)
    BACKEND_SCHEMA_STATE_BEFORE=$(state_get backend_schema)
    state_set previous "$old_ver"
    if [ -n "$backup_file" ]; then
        backup_state_set "$backup_file" "$old_ver"
    else
        backup_state_clear
    fi
    if [ -n "$backend_backup" ]; then
        backend_backup_state_set "$backend_backup" "$old_ver" "$BACKEND_SCHEMA_BEFORE"
    else
        backend_backup_state_clear
    fi
    switch_current "$new_ver"
    say "release:   $old_ver -> $new_ver"

    if have_systemd; then
        if [ "$daemon_role" = 1 ] && write_unit "$SERVER_DIR/releases/$new_ver"; then
            unit_changed=1
        fi
        if [ "$backend_role" = 1 ] && write_backend_unit "$SERVER_DIR/releases/$new_ver"; then
            BACKEND_UNIT_CHANGED=1
        fi
        if [ "$unit_changed$BACKEND_UNIT_CHANGED" != 00 ] && ! sc daemon-reload; then
            warn 'systemd could not reload the service units'
            roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed" 0
            exit $?
        fi
        if [ "$daemon_role" = 0 ]; then
            :
        elif [ "$was_active" = 1 ]; then
            sc_start restart || true
            if wait_healthy "$HEALTH_WAIT" "$new_ver" "$old_pid"; then
                say "daemon:    healthy as $new_ver (pid $(health_value pid), protocol $(health_value protocol))"
            else
                warn "the new daemon did not become healthy within ${HEALTH_WAIT}s ($(describe_wait_failure))"
                roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed"
                exit $?
            fi
        else
            say "service:   was not running, left stopped (start it with \`$PROG start\`)"
        fi
        if [ "$BACKEND_WAS_ACTIVE" = 1 ]; then
            BACKEND_RESTARTED=1
            BACKEND_HELD=
            sc_start restart "$BACKEND_UNIT" || true
            if wait_backend_healthy "$HEALTH_WAIT" "$backend_pid"; then
                say "backend:   healthy on $new_ver (pid $(backend_value pid))"
            else
                warn "the new backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure))"
                roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed"
                exit $?
            fi
        elif [ "$backend_role" = 1 ]; then
            say "backend:   was not running, left stopped (start it with \`$PROG backend start\`; $new_ver upgrades its database at that start if its schema is newer)"
        fi
    else
        if [ "$daemon_role" = 0 ]; then
            :
        elif [ "$was_active" = 1 ]; then
            if ! stop_daemon_bg; then
                warn "the old daemon (pid $old_pid) did not stop cleanly"
                roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed"
                exit $?
            fi
            start_daemon_bg "$SERVER_DIR/current" || true
            if wait_healthy "$HEALTH_WAIT" "$new_ver" "$old_pid"; then
                say "daemon:    healthy as $new_ver (pid $(health_value pid), protocol $(health_value protocol))"
            else
                warn "the new daemon did not become healthy within ${HEALTH_WAIT}s ($(describe_wait_failure))"
                roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed"
                exit $?
            fi
        else
            say "service:   was not running, left stopped (start it with \`$PROG start\`)"
        fi
        if [ "$BACKEND_WAS_ACTIVE" = 1 ]; then
            if [ "$BACKEND_STOPPED" = 0 ]; then
                stop_backend || true
            fi
            BACKEND_RESTARTED=1
            BACKEND_HELD=
            start_backend_bg "$SERVER_DIR/current" || true
            if wait_backend_healthy "$HEALTH_WAIT" "$backend_pid"; then
                say "backend:   healthy on $new_ver (pid $(backend_value pid))"
            else
                warn "the new backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure))"
                roll_back_failed_upgrade "$old_ver" "$new_ver" "$backup_file" "$unit_changed" "$placed"
                exit $?
            fi
        elif [ "$backend_role" = 1 ]; then
            say "backend:   was not running, left stopped (start it with \`$PROG backend start\`; $new_ver upgrades its database at that start if its schema is newer)"
        fi
    fi
    BACKEND_HELD=
    prune_releases
    [ "$daemon_role" = 0 ] || prune_backups "$data"
    [ "$backend_role" = 0 ] || prune_backups "$backend_data"
    say "Upgraded to $new_ver. The previous release $old_ver is kept: \`$PROG rollback\` goes back."
}

# The backend is stopped after a failed upgrade. When the new release changed the schema of its database (it migrated it), the old release cannot
# open it: the database as the new release left it is copied aside, and the copy taken before the upgrade goes in its place. A database that
# cannot be copied aside stays as it is, and false is returned: nothing is replaced without a copy.
recover_backend_database() {
    local new_ver="$1" data now kept
    data=$(backend_data_dir)
    [ -n "$BACKEND_BACKUP" ] && [ -f "$BACKEND_BACKUP" ] || return 0
    if [ ! -f "$data/backend.sqlite" ]; then
        put_back_database "$BACKEND_BACKUP" "$data" backend.sqlite || return 1
        say "backend:   database put back from $BACKEND_BACKUP"
        return 0
    fi
    now=$(ctl schema-version "$data" --file backend.sqlite 2>/dev/null || true)
    [ "$now" != "$BACKEND_SCHEMA_BEFORE" ] || return 0
    kept=$(backup_name "$data/backups" failed-upgrade "to-$new_ver")
    if ! ctl backup "$data" "$kept" --file backend.sqlite; then
        warn "the backend database that $new_ver left (schema ${now:-unknown}) could not be copied aside, so it was not replaced: $BACKEND_BACKUP is the copy from before the upgrade"
        return 1
    fi
    say "kept:      $kept (the backend database as $new_ver left it; what was written there since the upgrade is only in it)"
    put_back_database "$BACKEND_BACKUP" "$data" backend.sqlite || return 1
    say "backend:   $new_ver had changed the database (schema $BACKEND_SCHEMA_BEFORE -> ${now:-unknown}): put back $BACKEND_BACKUP"
}

# The new daemon or backend did not start: the old release is back in place, and the databases too when the old one cannot read them. Never
# returns 0.
roll_back_failed_upgrade() {
    local old_ver="$1" new_ver="$2" backup_file="$3" unit_changed="$4" placed="$5" skip_release="${6:-1}" data backend_ok=1
    data=$(data_dir)
    if [ "$AUTO_UPGRADE$skip_release" = 11 ]; then
        skip_automatic_release "$new_ver" || warn "could not record the failed automatic update"
    fi
    warn "going back to $old_ver"
    BACKEND_HELD=
    # The backend stops before `current` moves: nothing may hold its database while it is checked and put back.
    if [ "$BACKEND_RESTARTED" = 1 ] && ! stop_backend; then
        warn "$BACKEND_UNIT did not stop, so its database is left as $new_ver made it"
        backend_ok=0
    fi
    switch_current "$old_ver"
    # What `rollback` knew before this attempt stays true.
    if [ -n "$PREVIOUS_BEFORE" ]; then state_set previous "$PREVIOUS_BEFORE"; else state_clear previous; fi
    if [ -n "$BACKUP_BEFORE" ]; then backup_state_set "$BACKUP_BEFORE" "$BACKUP_FROM_BEFORE"; else backup_state_clear; fi
    if [ -n "$BACKEND_BACKUP_BEFORE" ]; then
        backend_backup_state_set "$BACKEND_BACKUP_BEFORE" "$BACKEND_BACKUP_FROM_BEFORE" "$BACKEND_SCHEMA_STATE_BEFORE"
    else
        backend_backup_state_clear
    fi
    if have_systemd && { [ "$unit_changed" = 1 ] || [ "$BACKEND_UNIT_CHANGED" = 1 ]; }; then
        [ "$unit_changed" = 0 ] || write_unit "$SERVER_DIR/releases/$old_ver" || true
        [ "$BACKEND_UNIT_CHANGED" = 0 ] || write_backend_unit "$SERVER_DIR/releases/$old_ver" || true
        sc daemon-reload || warn 'systemd could not reload the previous service units'
    fi
    # A backend that started on the new release may have migrated its database; one stopped for its copy only has to start again.
    if [ "$BACKEND_RESTARTED" = 1 ] && [ "$backend_ok" = 1 ]; then
        recover_backend_database "$new_ver" || backend_ok=0
    fi
    if [ "$backend_ok" = 0 ]; then
        # Not started on a database that the old release would refuse: it stays down until it is put right by hand.
        warn "the backend is not started again on $old_ver: see \`$PROG backend logs\` and the copies in $(backend_data_dir)/backups"
        BACKEND_WAS_ACTIVE=failed
    elif [ "$BACKEND_RESTARTED" = 1 ] || [ "$BACKEND_STOPPED" = 1 ]; then
        if have_systemd; then
            sc_start start "$BACKEND_UNIT" || true
        else
            start_backend_bg "$SERVER_DIR/current" || true
        fi
        if wait_backend_healthy "$HEALTH_WAIT"; then
            say "backend:   healthy again on $old_ver"
        else
            warn "the backend does not start on $old_ver either: see \`$PROG backend logs\`"
            BACKEND_WAS_ACTIVE=failed
        fi
    fi
    if [ "$DAEMON_WAS_ACTIVE" = 0 ]; then
        [ "$BACKEND_WAS_ACTIVE" != failed ] || return "$EXIT_ROLLBACK_FAILED"
        [ "$placed" = 0 ] || rm -rf "$SERVER_DIR/releases/$new_ver"
        say "The upgrade to $new_ver failed and $old_ver is in place as before"
        return "$EXIT_ROLLED_BACK"
    fi
    if have_systemd; then
        sc_start restart || true
    else
        stop_daemon_bg || true
        if [ -n "${LAST_DAEMON_BG_PID:-}" ]; then
            stop_pid "$LAST_DAEMON_BG_PID" || true
            LAST_DAEMON_BG_PID=
        fi
        if ! wait_healthy 0 "$old_ver"; then
            start_daemon_bg "$SERVER_DIR/current" || true
        fi
    fi
    if wait_healthy "$HEALTH_WAIT" "$old_ver"; then
        [ "$BACKEND_WAS_ACTIVE" != failed ] || return "$EXIT_ROLLBACK_FAILED"
        [ "$placed" = 0 ] || rm -rf "$SERVER_DIR/releases/$new_ver"
        prune_backups "$data"
        say "daemon:    healthy again as $old_ver"
        say "The upgrade to $new_ver failed and $old_ver is running as before: see \`$PROG logs\`"
        return "$EXIT_ROLLED_BACK"
    fi
    if [ -n "$backup_file" ] && [ -f "$backup_file" ]; then
        warn "$old_ver does not start either: restoring the database copy $backup_file"
        if have_systemd; then
            sc stop "$UNIT" || true
        else
            stop_daemon_bg || true
            if [ -n "${LAST_DAEMON_BG_PID:-}" ]; then
                stop_pid "$LAST_DAEMON_BG_PID" || true
                LAST_DAEMON_BG_PID=
            fi
        fi
        restore_database "$backup_file" "$data"
        if have_systemd; then
            sc_start start || true
        else
            start_daemon_bg "$SERVER_DIR/current" || true
        fi
        if wait_healthy "$HEALTH_WAIT" "$old_ver"; then
            [ "$BACKEND_WAS_ACTIVE" != failed ] || return "$EXIT_ROLLBACK_FAILED"
            [ "$placed" = 0 ] || rm -rf "$SERVER_DIR/releases/$new_ver"
            say "daemon:    healthy again as $old_ver, on the database copy taken before the upgrade"
            return "$EXIT_ROLLED_BACK"
        fi
    fi
    warn "$old_ver does not start either: see \`$PROG logs\`"
    return "$EXIT_ROLLBACK_FAILED"
}

# Puts a backup in place of the database of a role that is stopped: the daemon's `clowdy.db`, or the backend's `backend.sqlite` when a third
# argument names it. The write-ahead files belong to the database being replaced. The caller copies that database aside first. False, with the
# reason on stderr, when the copy cannot be put in place; the database is then as it was.
put_back_database() {
    local backup_file="$1" data="$2" file="${3:-clowdy.db}"
    [ -f "$backup_file" ] || { warn "no backup file $backup_file"; return 1; }
    if ! cp "$backup_file" "$data/$file.restoring" || ! chmod 600 "$data/$file.restoring"; then
        rm -f "$data/$file.restoring"
        warn "could not copy $backup_file into $data (is the disk full?): $data/$file is as it was"
        return 1
    fi
    rm -f "$data/$file-wal" "$data/$file-shm"
    mv -f "$data/$file.restoring" "$data/$file" || { warn "could not put $backup_file in place of $data/$file"; return 1; }
}

restore_database() {
    put_back_database "$@" || die "the database copy was not put back"
}

cmd_rollback() {
    local force=0 restore=0 previous current target backup_file backup_from data was_active=0 old_pid=0 switch=1 backend_pid='' backend_failed=0
    local backend_data backend_backup backend_from backend_schema now kept from restore_daemon=0 restore_backend=0 backend_was_active=0
    while [ $# -gt 0 ]; do
        case $1 in
        --force) force=1 ;;
        --restore-backup) restore=1 ;;
        *) usage_error "rollback: unknown option $1" ;;
        esac
        shift
    done
    [ -d "$SERVER_DIR" ] || die 'nothing is installed'
    if has_role backend && backend_uses_postgres; then
        die 'Use the PostgreSQL backend recovery procedure to roll back this release'
    fi
    acquire_lock
    current=$(current_version || true)
    previous=$(state_get previous)
    [ -n "$current" ] || die 'nothing is installed'
    [ -n "$previous" ] && [ -d "$SERVER_DIR/releases/$previous" ] || die 'there is no previous release to go back to'
    backup_file=$(state_get backup)
    backup_from=$(state_get backup_from)
    backend_backup=$(state_get backend_backup)
    backend_from=$(state_get backend_backup_from)
    backend_schema=$(state_get backend_schema)
    data=$(data_dir)
    backend_data=$(backend_data_dir)
    target=$previous
    if [ "$restore" = 1 ]; then
        # The daemon's copy goes back whenever there is one. The backend's goes back only when the newer release upgraded the database since
        # (its schema version moved) and the older one cannot open it: a backend database that it can open keeps what was written since.
        has_role daemon && [ -n "$backup_file" ] && [ -f "$backup_file" ] && restore_daemon=1
        if has_role backend && [ -n "$backend_backup" ] && [ -f "$backend_backup" ]; then
            if [ ! -f "$backend_data/backend.sqlite" ]; then
                restore_backend=1
            else
                now=$(ctl schema-version "$backend_data" --file backend.sqlite) ||
                    die "the schema version of the backend database could not be read, so it is not known whether its copy has to go back"
                if [ "$now" != "$backend_schema" ]; then
                    restore_backend=1
                else
                    say "backend:   its database keeps schema $now, which $backend_from opens: it stays as it is"
                fi
            fi
        fi
        if [ "$restore_daemon$restore_backend" = 00 ]; then
            [ -z "$now" ] || die "nothing to put back: the backend database was not upgraded since its copy, so \`$PROG rollback\` goes back without it"
            die 'there is no database backup of the last upgrade to restore'
        fi
        from=$backup_from
        [ "$restore_daemon" = 1 ] || from=$backend_from
        # A rollback that was made without the copy and left the old release unable to open the database: the release is the right one already.
        if [ -n "$from" ] && [ "$from" = "$current" ]; then
            switch=0
            target=$current
        elif [ -n "$from" ] && [ "$from" != "$previous" ]; then
            die "the database copy of the last upgrade was taken under $from, which is neither the running release ($current) nor the previous one ($previous)"
        fi
        [ "$restore_backend" = 0 ] || [ -z "$backend_from" ] || [ "$backend_from" = "$target" ] ||
            die "the backend's database copy $backend_backup was taken under $backend_from, not $target"
    fi
    check_release_dir "$SERVER_DIR/releases/$target"
    # A release from before roles has no backend: the backend unit would start nothing.
    ! has_role backend || [ -f "$SERVER_DIR/releases/$target/daemon/backend.js" ] ||
        die "$target has no backend role: leave it out first (\`$PROG roles set daemon\`), or stay on $current"
    # The release the backend copy was taken under opened a database of that schema version. When the version has moved since, the newer release
    # migrated the database and the older one refuses it: going back then means putting the copy back, which loses what was written since.
    if has_role backend && [ "$restore_backend" = 0 ] && [ "$switch" = 1 ] && [ -n "$backend_schema" ] &&
        [ "$backend_from" = "$target" ] && [ -f "$backend_data/backend.sqlite" ]; then
        now=$(ctl schema-version "$backend_data" --file backend.sqlite) ||
            die "rollback refused: the schema version of the backend database could not be read, so it is not known whether $target can open it"
        if [ "$now" != "$backend_schema" ]; then
            if [ -n "$backend_backup" ] && [ -f "$backend_backup" ]; then
                die "rollback refused: $current upgraded the backend database (schema $backend_schema -> $now), and $target cannot open it. \`$PROG rollback --restore-backup\` goes back with the copy taken before the upgrade ($backend_backup): what was written since is lost from the database, and kept only in a before-rollback copy. Or stay on $current"
            fi
            die "rollback refused: $current upgraded the backend database (schema $backend_schema -> $now), $target cannot open it, and the copy taken before the upgrade is gone. Stay on $current"
        fi
    fi
    refuse_active_runs "$force" rollback

    ! has_role daemon || ! service_wanted || was_active=1
    if has_role daemon && read_health; then
        old_pid=$(health_value pid)
    fi
    # A copy cannot be put under a daemon that is running outside the service: it would be writing to the file that is replaced.
    if [ "$restore_daemon" = 1 ] && [ "$was_active" = 0 ] && [ "$old_pid" != 0 ]; then
        die "a daemon runs outside the service (pid $old_pid): stop it first, then run this again"
    fi
    has_role backend && backend_wanted && backend_was_active=1
    # Nor under a backend outside the service.
    if [ "$restore_backend" = 1 ] && [ "$backend_was_active" = 0 ] && read_backend_health; then
        die "a backend runs outside the service (pid $(backend_value pid)): stop it first, then run this again"
    fi

    if [ "$switch" = 1 ]; then
        say "Rolling back $current -> $previous"
    else
        say "Putting back the database copy of $from, on $current"
    fi
    if [ "$restore" = 0 ] && has_role daemon; then
        warn "if $current migrated the database, $previous may not be able to open it: then run \`$PROG rollback --restore-backup\`, which puts back the copy taken before the upgrade (changes made since are lost)"
    fi
    if [ "$restore_backend" = 1 ]; then
        # Stopped first, and copied aside while nothing writes: the database replaced here stays recoverable as it was.
        if ! stop_backend; then
            if have_systemd; then
                die "$BACKEND_UNIT did not stop, so its database was not replaced and nothing was rolled back"
            fi
            die "the backend did not stop, so its database was not replaced and nothing was rolled back"
        fi
        if [ -f "$backend_data/backend.sqlite" ]; then
            kept=$(backup_name "$backend_data/backups" before-rollback "from-$current")
            if ! ctl backup "$backend_data" "$kept" --file backend.sqlite; then
                if [ "$backend_was_active" = 1 ]; then
                    if have_systemd; then sc_start start "$BACKEND_UNIT" || true; else start_backend_bg "$SERVER_DIR/current" || true; fi
                fi
                die "the backend database could not be copied first, so it was not replaced and nothing was rolled back"
            fi
            say "kept:      $kept (the backend database as it was; what was written since the upgrade is only in it)"
        fi
        if ! put_back_database "$backend_backup" "$backend_data" backend.sqlite; then
            if [ "$backend_was_active" = 1 ]; then
                if have_systemd; then sc_start start "$BACKEND_UNIT" || true; else start_backend_bg "$SERVER_DIR/current" || true; fi
            fi
            die "the backend's database copy was not put back, and nothing was rolled back"
        fi
        say "database:  restored the backend's from $backend_backup"
    fi
    if [ "$restore_daemon" = 1 ]; then
        # Stopped first, also when it is restarting after a crash: nothing may hold the database while it is replaced.
        if have_systemd; then
            sc stop "$UNIT" || true
        elif [ "$was_active" = 1 ]; then
            stop_daemon_bg || die "the daemon did not stop, so its database was not replaced and nothing was rolled back"
        fi
        mkdir -p "$data/backups"
        # What is there now stays recoverable too.
        if [ -f "$data/clowdy.db" ]; then
            ctl backup "$data" "$data/backups/before-rollback-$(date -u +%Y%m%dT%H%M%SZ)-from-$current.db" || warn 'the current database could not be copied first'
        fi
        restore_database "$backup_file" "$data"
        say "database:  restored from $backup_file"
    fi
    if [ "$switch" = 1 ]; then
        if [ "$current" -gt "$previous" ] 2>/dev/null; then
            skip_automatic_release "$current" || warn "could not record the rolled-back automatic update"
        fi
        switch_current "$previous"
        state_set previous "$current"
        # The copies stay: they are the way back when the release that was rolled back to cannot open a database.
        if [ "$restore" = 1 ]; then
            backup_state_clear
            backend_backup_state_clear
        fi
    else
        backup_state_clear
        backend_backup_state_clear
    fi
    if has_role backend; then
        if have_systemd; then
            if write_backend_unit "$SERVER_DIR/releases/$target"; then
                sc daemon-reload
            fi
            if [ "$restore_backend" = 1 ] && [ "$backend_was_active" = 1 ]; then
                sc_start start "$BACKEND_UNIT" || true
                if wait_backend_healthy "$HEALTH_WAIT"; then
                    say "backend:   healthy on $target (pid $(backend_value pid))"
                else
                    warn "the backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
                    backend_failed=1
                fi
            elif [ "$switch" = 1 ] && backend_active; then
                read_backend_health && backend_pid=$(backend_value pid)
                sc_start restart "$BACKEND_UNIT" || true
                if wait_backend_healthy "$HEALTH_WAIT" "$backend_pid"; then
                    say "backend:   healthy on $target (pid $(backend_value pid))"
                else
                    warn "the backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
                    backend_failed=1
                fi
            fi
        else
            if [ "$restore_backend" = 1 ] && [ "$backend_was_active" = 1 ]; then
                start_backend_bg "$SERVER_DIR/current" || true
                if wait_backend_healthy "$HEALTH_WAIT"; then
                    say "backend:   healthy on $target (pid $(backend_value pid))"
                else
                    warn "the backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
                    backend_failed=1
                fi
            elif [ "$switch" = 1 ] && [ "$backend_was_active" = 1 ]; then
                if read_backend_health; then
                    backend_pid=$(backend_value pid)
                fi
                stop_backend_bg || true
                start_backend_bg "$SERVER_DIR/current" || true
                if wait_backend_healthy "$HEALTH_WAIT" "$backend_pid"; then
                    say "backend:   healthy on $target (pid $(backend_value pid))"
                else
                    warn "the backend did not become healthy within ${HEALTH_WAIT}s ($(describe_backend_failure)); see: $PROG backend logs"
                    backend_failed=1
                fi
            fi
        fi
    fi
    # The daemon keeps running when nothing of its own changes: no other release, and no copy of its database put back.
    if ! has_role daemon || { [ "$switch" = 0 ] && [ "$restore_daemon" = 0 ]; }; then
        :
    elif have_systemd; then
        if write_unit "$SERVER_DIR/releases/$target"; then
            sc daemon-reload
        fi
        if [ "$was_active" = 1 ]; then
            if [ "$restore_daemon" = 1 ]; then
                sc_start start || true
            else
                sc_start restart || true
            fi
            if wait_healthy "$HEALTH_WAIT" "$target" "$old_pid"; then
                say "daemon:    healthy as $target (pid $(health_value pid))"
            else
                warn "the daemon did not become healthy within ${HEALTH_WAIT}s ($(describe_wait_failure)); see: $PROG logs"
                if [ "$restore" = 0 ] && [ -n "$backup_file" ] && [ -f "$backup_file" ] && [ "$backup_from" = "$target" ]; then
                    warn "if it cannot open the database, \`$PROG rollback --restore-backup\` puts back the copy taken before the upgrade"
                fi
                exit 1
            fi
        else
            say "service:   was not running, left stopped"
        fi
    else
        if [ "$was_active" = 1 ]; then
            if [ "$restore_daemon" = 0 ]; then
                stop_daemon_bg || die "could not stop the daemon process (pid $old_pid)"
            fi
            start_daemon_bg "$SERVER_DIR/current" || true
            if wait_healthy "$HEALTH_WAIT" "$target" "$old_pid"; then
                say "daemon:    healthy as $target (pid $(health_value pid))"
            else
                warn "the daemon did not become healthy within ${HEALTH_WAIT}s ($(describe_wait_failure)); see: $PROG logs"
                if [ "$restore" = 0 ] && [ -n "$backup_file" ] && [ -f "$backup_file" ] && [ "$backup_from" = "$target" ]; then
                    warn "if it cannot open the database, \`$PROG rollback --restore-backup\` puts back the copy taken before the upgrade"
                fi
                exit 1
            fi
        else
            say "service:   was not running, left stopped"
        fi
    fi
    [ "$backend_failed" = 0 ] || exit 1
    if [ "$switch" = 1 ]; then
        say "Rolled back to $previous."
    else
        say "Restored."
    fi
}

cmd_uninstall() {
    local purge=0 yes=0 data answer backend_data purge_backend=0
    while [ $# -gt 0 ]; do
        case $1 in
        --purge) purge=1 ;;
        --yes) yes=1 ;;
        *) usage_error "uninstall: unknown option $1" ;;
        esac
        shift
    done
    data=$(data_dir)
    # Only what this script made is removed: CLOWDY_SERVER_DIR may name any folder.
    case $SERVER_DIR in
    '' | / | "$HOME") die "refusing to remove $SERVER_DIR" ;;
    esac
    case $HOME/ in
    "$SERVER_DIR"/*) die "refusing to remove $SERVER_DIR: your home folder is inside it" ;;
    esac
    if [ -d "$SERVER_DIR" ] && [ ! -d "$SERVER_DIR/releases" ] && [ ! -L "$SERVER_DIR/current" ]; then
        die "$SERVER_DIR is not a Clowdy server folder (no releases folder and no current link): not removing it"
    fi
    if [ "$purge" = 0 ]; then
        case $data/ in
        "$SERVER_DIR"/*) die "the data folder $data is inside $SERVER_DIR, which would go with it: move CLOWDY_DATA_DIR out of it, or run \`uninstall --purge\` to delete both" ;;
        esac
    fi
    if [ "$purge" = 1 ]; then
        case $data in
        '' | / | "$HOME" | "$HOME"/) die "refusing to purge $data" ;;
        /*) ;;
        *) die "the data folder is not an absolute path: $data" ;;
        esac
        if has_role daemon || [ -e "$data" ]; then
            [ -f "$data/clowdy.db" ] || [ -f "$data/daemon.json" ] || [ -f "$data/daemon.lock" ] || die "$data does not look like a Clowdy data folder (no clowdy.db or daemon.json): not purging it"
        fi
        # The backend's folder goes too when it is plainly the backend's: its database, its endpoint record or its credentials are there.
        backend_data=$(backend_data_dir)
        case $backend_data in
        '' | / | "$HOME" | "$HOME"/ | "$data" | "$data"/) ;;
        /*)
            # Never a folder that holds the home folder, the daemon's data or the releases: those are not the backend's alone.
            case ${HOME%/}/ in "${backend_data%/}"/*) backend_data= ;; esac
            case ${data%/}/ in "${backend_data%/}"/*) backend_data= ;; esac
            case ${SERVER_DIR%/}/ in "${backend_data%/}"/*) backend_data= ;; esac
            if [ -z "$backend_data" ]; then
                warn "the backend's data folder $(backend_data_dir) holds other folders too: not purging it"
            elif [ -f "$backend_data/backend.sqlite" ] || [ -f "$backend_data/endpoint.json" ] || [ -f "$backend_data/local-credentials.json" ]; then
                purge_backend=1
            fi
            ;;
        esac
        if [ "$yes" = 0 ]; then
            [ -t 0 ] || die "--purge deletes every chat, task and token in $data: run it with --yes to confirm"
            [ "$purge_backend" = 0 ] || printf 'It also deletes the backend in %s: every user, team, Space, task and machine pairing it holds.\n' "$backend_data"
            printf 'This deletes everything in %s (chats, tasks, settings, the access token).\nType "purge" to continue: ' "$data"
            read -r answer
            [ "$answer" = purge ] || die 'not purged'
        fi
    fi

    [ ! -d "$SERVER_DIR" ] || acquire_lock
    warn_active_runs
    if have_systemd; then
        sc disable --now "$AUTO_UPDATE_TIMER" >/dev/null 2>&1 || true
        sc stop "$AUTO_UPDATE_SERVICE" >/dev/null 2>&1 || true
        sc disable --now "$UNIT" >/dev/null 2>&1 || true
        sc reset-failed "$UNIT" >/dev/null 2>&1 || true
        sc disable --now "$BACKEND_UNIT" >/dev/null 2>&1 || true
        sc reset-failed "$BACKEND_UNIT" >/dev/null 2>&1 || true
    else
        stop_daemon_bg >/dev/null 2>&1 || warn "could not stop the daemon process"
        stop_backend_bg >/dev/null 2>&1 || warn "could not stop the backend process"
    fi
    for answer in "$UNIT" "$BACKEND_UNIT" "$AUTO_UPDATE_TIMER" "$AUTO_UPDATE_SERVICE"; do
        if [ -f "$UNIT_DIR/$answer" ]; then
            rm -f "$UNIT_DIR/$answer"
            have_systemd && sc daemon-reload
            say "removed:   $UNIT_DIR/$answer"
        fi
    done
    if [ -L "$BIN_DIR/clowdy-server" ]; then
        case $(readlink "$BIN_DIR/clowdy-server") in
        "$SERVER_DIR"/*)
            rm -f "$BIN_DIR/clowdy-server"
            say "removed:   $BIN_DIR/clowdy-server"
            ;;
        esac
    fi
    if [ -d "$SERVER_DIR" ]; then
        rm -rf "$SERVER_DIR"
        say "removed:   $SERVER_DIR"
    fi

    if [ "$purge" = 1 ]; then
        rm -rf "$data"
        rm -f "$ENV_FILE"
        say "removed:   $data and $ENV_FILE"
        if [ "$purge_backend" = 1 ]; then
            rm -rf "$backend_data"
            say "removed:   $backend_data (backend)"
        fi
        # The settings name the backend folder: they stay with a folder that was kept.
        if [ -f "$BACKEND_ENV_FILE" ] && { [ "$purge_backend" = 1 ] || [ ! -e "$backend_data" ]; }; then
            rm -f "$BACKEND_ENV_FILE"
            say "removed:   $BACKEND_ENV_FILE"
        fi
    else
        say "kept:      $data (the database, the token and the chats), and $ENV_FILE"
        [ ! -e "$(backend_data_dir)" ] || say "kept:      $(backend_data_dir) (the backend), and $BACKEND_ENV_FILE"
        say "           reinstall to pick them up again, or run \`uninstall --purge\` to delete them"
    fi
    # What this script made and nothing else: a folder that still holds something of the account's stays.
    rmdir "$(dirname "$ENV_FILE")" "$HOME/.local/share/clowdy" 2>/dev/null || true
    say "Your projects (~/Clowdy) are untouched. Lingering, if it was switched on, stays on: loginctl disable-linger $(id -un)"
}

# ---- main -------------------------------------------------------------------------------------------------------------------------------------

main() {
    [ $# -gt 0 ] || {
        cmd_help
        return 0
    }
    local command="$1"
    shift
    case $command in
    install) cmd_install "$@" ;;
    status) cmd_status "$@" ;;
    start) cmd_start "$@" ;;
    stop) cmd_stop "$@" ;;
    restart) cmd_restart "$@" ;;
    logs) cmd_logs "$@" ;;
    run) cmd_run "$@" ;;
    backup) cmd_backup "$@" ;;
    upgrade) cmd_upgrade "$@" ;;
    auto-update) cmd_auto_update "$@" ;;
    server-update) cmd_server_update "$@" ;;
    server-update-request) cmd_server_update_request "$@" ;;
    server-update-recover) cmd_server_update_recover "$@" ;;
    rollback) cmd_rollback "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    roles) cmd_roles "$@" ;;
    backend) cmd_backend "$@" ;;
    pair) cmd_pair "$@" ;;
    remote) cmd_remote "$@" ;;
    machine) cmd_machine "$@" ;;
    print-unit) cmd_print_unit "$@" ;;
    prepare-data) cmd_prepare_data "$@" ;;
    --version | version | -V) cmd_version ;;
    help | --help | -h) cmd_help ;;
    *) usage_error "unknown command: $command" ;;
    esac
}

[ -n "${CLOWDY_SERVER_SOURCE_ONLY:-}" ] || main "$@"
