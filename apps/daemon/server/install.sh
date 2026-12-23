#!/bin/sh
# Installs the Clowdy server for the current account or upgrades an existing installation.
# Everything it does is `bin/clowdy-server install`; see `bin/clowdy-server help`.
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)

exec "$here/bin/clowdy-server" install "$@"
