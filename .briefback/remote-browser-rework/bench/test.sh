#!/bin/sh
# usage: test.sh <checkout> <bun test arguments, relative to apps/daemon>
# Runs daemon tests in a disposable Linux container with sandboxed Chromium.
set -eu
checkout=$1
shift
exec docker run --rm --init --pull never --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
    --security-opt "seccomp=${SECCOMP:?path to playwright-seccomp.json}" --shm-size 256m \
    -e CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
    --mount "type=bind,src=$checkout,dst=/repo,readonly" -w /repo/apps/daemon \
    --entrypoint /usr/local/bin/bun "${IMAGE:-clo1015-chromium-bun:latest}" test --timeout 20000 "$@"
