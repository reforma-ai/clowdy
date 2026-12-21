#!/bin/bash
set -euo pipefail
umask 077

backup=$1
data=$2
state=$3
pg_port=$4

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

install -d -m 0700 "$state"
exec 9>"$state/restore.lock"
flock -n 9 || fail 'Another Cloud restore is running'

uid=$(id -u clowdy)
user_service() {
    runuser -u clowdy -- env XDG_RUNTIME_DIR="/run/user/$uid" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
        systemctl --user show clowdy-backend.service --property="$1" --value
}
[[ $(user_service LoadState) == loaded &&
    $(user_service ActiveState) == inactive &&
    $(user_service UnitFileState) == disabled ]] ||
    fail 'Restore requires a provisioned backend with its service inactive and disabled'

for path in "$backup" "$backup/backend.dump" "$backup/local-credentials.json" "$backup/task-attachments"; do
    [[ ! -L $path && $(stat -c %u -- "$path") == 0 ]] ||
        fail 'Stage a root-owned backup without symbolic links'
done
[[ -d $backup && -d $backup/task-attachments && -f $backup/backend.dump && -s $backup/local-credentials.json && -f $backup/local-credentials.json ]] ||
    fail 'Backup must contain backend.dump, local-credentials.json and task-attachments'
[[ -z $(find "$backup/task-attachments" ! -type d ! -type f -print -quit) ]] ||
    fail 'Task attachments must contain only files and directories'

psql() {
    runuser -u postgres -- psql --no-psqlrc -X -qAt -v ON_ERROR_STOP=1 -p "$pg_port" -d clowdy "$@"
}

occupied=$(psql -c "
    SELECT EXISTS (
        SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
    ) OR EXISTS (
        SELECT FROM pg_catalog.pg_namespace
        WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public', 'information_schema')
    )")
[[ $occupied == f ]] || fail 'The target database is occupied. Restore requires a fresh database'

# Check the pending marker before reusing files left by an interrupted restore.
# Compare the backup files before allowing a retry so the database and files stay paired.
if [[ -e $state/restore-pending && -f $data/local-credentials.json && -d $data/task-attachments ]]; then
    if ! cmp -s "$backup/local-credentials.json" "$data/local-credentials.json" ||
        ! diff -qr "$backup/task-attachments" "$data/task-attachments" >/dev/null; then
        fail 'The staged data belongs to a different backup'
    fi
else
    [[ ! -L $data && -d $data && -z $(find "$data" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
        fail 'The target backend data directory must be empty'
    stage=$(mktemp -d "${data}.restore.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    install -m 0600 "$backup/local-credentials.json" "$stage/local-credentials.json"
    cp -R -- "$backup/task-attachments" "$stage/task-attachments"
    chmod -R u=rwX,go= "$stage"
    chown -R clowdy: "$stage"
    touch "$state/restore-pending"
    # GNU mv replaces the empty directory atomically and refuses a populated one.
    mv -T -- "$stage" "$data"
fi

# A failed restore leaves the database transaction rolled back and activation blocked.
runuser -u postgres -- pg_restore -p "$pg_port" -d clowdy --role=clowdy \
    --single-transaction --exit-on-error --no-owner --no-privileges < "$backup/backend.dump"
rm -- "$state/restore-pending"
printf '%s\n' 'Restored the Cloud database, backend identity and task attachments'
