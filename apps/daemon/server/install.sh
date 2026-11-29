#!/bin/sh
# Installs the Clowdy server from the package folder this file is in: no root, idempotent, and an upgrade when another version is installed.
# Everything it does is `bin/clowdy-server install`; see `bin/clowdy-server help`.
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)

exec "$here/bin/clowdy-server" install "$@"
