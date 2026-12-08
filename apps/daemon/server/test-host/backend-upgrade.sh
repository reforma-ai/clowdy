#!/bin/bash
# Disposable lifecycle check of the packaged backend across its schema 9 -> 10 upgrade, on synthetic data only. Runs as the `clowdy` user of a
# throwaway host from host.sh, never on a real one. ~/pkgs holds three linux-arm64 tarballs built with `bun scripts/server-bundle.ts`:
#   1.0.0  from a revision whose backend schema is 9 (before the Organization access upgrade)
#   2.0.0  from a revision whose backend schema is 10
#   2.0.1  the same revision as 2.0.0; this script makes its backend refuse its address after it has upgraded the database
#
#   backend-upgrade.sh <roles>     roles: backend, or daemon,backend
#
# It prints each step with its exit code, and the schema, row counts, release, state, backups and services after it.
set -u
mkdir -p /tmp/scripts
cat >/tmp/scripts/dbinfo.js <<'PROBE'
// Prints the schema version and row counts of a backend database, without writing to it.
import { Database } from 'bun:sqlite';

const db = new Database(process.argv[2], { readonly: true });
const count = table => {
    try {
        return db.query(`SELECT count(*) AS n FROM ${table}`).get().n;
    } catch {
        return '-';
    }
};
const version = db.query('PRAGMA user_version').get().user_version;
const names = db
    .query('SELECT name FROM users ORDER BY name')
    .all()
    .map(row => row.name)
    .join(',');
let access = '-';
try {
    access = db
        .query('SELECT spaceAccess AS a, count(*) AS n FROM memberships GROUP BY spaceAccess')
        .all()
        .map(row => `${row.a}:${row.n}`)
        .join(',');
} catch {}
console.log(
    `schema=${version} users=${count('users')}[${names}] teams=${count('teams')} memberships=${count('memberships')} access=${access} spaces=${count('spaces')} tasks=${count('tasks')} audit=${count('audit_events')}`
);
PROBE
ROLES=$1
P=$HOME/pkgs
S=$HOME/.local/bin/clowdy-server
DATA=$HOME/.local/share/clowdy/backend
DB=$DATA/backend.sqlite
SERVER=$HOME/.local/share/clowdy/server
TOOLBUN=$P/clowdy-server-2.0.0-linux-arm64/bun/bun
export XDG_RUNTIME_DIR=/run/user/$(id -u)

step() {
    local name=$1
    shift
    echo "### $name: $*"
    "$@"
    echo "### exit=$? ($name)"
}

info() {
    echo "--- db: $("$TOOLBUN" /tmp/scripts/dbinfo.js "$DB" 2>&1)"
    echo "--- current: $(readlink "$SERVER/current")"
    echo "--- state: $(tr '\n' ' ' <"$SERVER/state" 2>/dev/null)"
    echo "--- backups: $(ls "$DATA/backups" 2>/dev/null | tr '\n' ' ')"
    echo "--- backend's own copies: $(cd "$DATA" && ls backend.v9-* 2>/dev/null | tr '\n' ' ')"
    echo "--- services: backend $(systemctl --user is-active clowdy-backend.service) daemon $(systemctl --user is-active clowdy-daemon.service)"
}

json() { "$TOOLBUN" -e "const o = JSON.parse(await Bun.stdin.text()); console.log($1)"; }

cd "$P"
for v in 1.0.0 2.0.0 2.0.1; do tar -xzf "clowdy-server-$v-linux-arm64.tar.gz"; done
# 2.0.1: a schema 10 package whose backend is started with an address it refuses after it has opened (and upgraded) the database.
mv clowdy-server-2.0.1-linux-arm64/daemon/backend.js clowdy-server-2.0.1-linux-arm64/daemon/backend-real.js
printf '%s\n' "process.env.CLOWDY_BACKEND_HOST = '203.0.113.7';" "await import('./backend-real.js');" >clowdy-server-2.0.1-linux-arm64/daemon/backend.js

step 'install 1.0.0 (schema 9)' "$P/clowdy-server-1.0.0-linux-arm64/install.sh" --roles "$ROLES" --fresh-only

A="$S backend admin"
alice=$($A user-create Alice | json "o.user?.id ?? o.id")
bob=$($A user-create Bob | json "o.user?.id ?? o.id")
team=$($A team-create Acme | json "o.user?.id ?? o.id")
echo "alice=$alice bob=$bob team=$team"
$A member-set "$team" "$alice" admin
$A member-set "$team" "$bob" member
$A memberships "$team"
$A pairing-create "$alice" >/dev/null
url=$(json o.url <"$DATA/endpoint.json")
token=$(json o.client.token <"$DATA/local-credentials.json")
api() { curl -sS -X "$1" -H "authorization: Bearer $token" -H 'x-clowdy-backend-protocol: 1' -H 'content-type: application/json' ${3:+-d "$3"} "$url$2"; }
default_team=$(api GET /v1/teams | json 'o[0].id')
space=$(api POST /v1/spaces "{\"teamId\":\"$default_team\",\"name\":\"Roadmap\"}" | json "o.user?.id ?? o.id")
api POST "/v1/spaces/$space/tasks" '{"title":"Ship schema 10"}' | json o.title
echo "populated: team $team, space $space"
info

step 'failed upgrade to 2.0.1 (upgrades, then does not start)' "$P/clowdy-server-2.0.1-linux-arm64/install.sh" --update-only
info

step 'upgrade to 2.0.0 (schema 10)' "$P/clowdy-server-2.0.0-linux-arm64/install.sh" --update-only
info
step 'v10 admin reads the memberships' $A memberships "$team"
step 'v10 audit has the upgrade' sh -c "$S backend admin audit | grep -o 'backend.upgraded'"
$A user-create Carol >/dev/null
echo "written on 2.0.0: Carol"

step 'downgrade with the installed script: refused' "$S" upgrade "$P/clowdy-server-1.0.0-linux-arm64.tar.gz"
info
step 'downgrade with the installed script and --force: goes back, database untouched' "$S" upgrade "$P/clowdy-server-1.0.0-linux-arm64.tar.gz" --force
info
step 'downgrade with the 1.0.0 package own (older) installer' "$P/clowdy-server-1.0.0-linux-arm64/install.sh"
info

step 'plain rollback: refused' "$S" rollback
info
step 'rollback --restore-backup' "$S" rollback --restore-backup
info
step 'v9 admin reads the users after recovery' $A users

step 'upgrade to 2.0.0 again' "$P/clowdy-server-2.0.0-linux-arm64/install.sh" --update-only
info
step 'status' "$S" status
