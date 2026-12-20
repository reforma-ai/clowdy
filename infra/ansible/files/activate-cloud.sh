#!/bin/bash
set -euo pipefail
umask 077

state=$1
action=$2
unit=clowdy-backend.service

install -d -m 0700 "$state"
exec 9>"$state/restore.lock"
if ! flock -n 9 || [[ -e $state/restore-pending ]]; then
    printf '%s\n' 'Finish or investigate the pending restore before activating the backend' >&2
    exit 1
fi

uid=$(id -u clowdy)
user_service() {
    runuser -u clowdy -- env XDG_RUNTIME_DIR="/run/user/$uid" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user "$@"
}
user_service daemon-reload
if ! user_service is-enabled --quiet "$unit"; then
    user_service enable "$unit"
    printf '%s\n' 'Backend service changed'
fi
if [[ $action == restart ]] || ! user_service is-active --quiet "$unit"; then
    user_service "$action" "$unit"
    printf '%s\n' 'Backend service changed'
fi
