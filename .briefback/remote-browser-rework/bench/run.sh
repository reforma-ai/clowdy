#!/bin/sh
# usage: run.sh <checkout> <label> <delay ms, one way per hop> [bytes per second] [bench file]
# Runs a bench from <checkout> in a disposable container with sandboxed Chromium. SECCOMP is Playwright's profile.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec docker run --rm --init --pull never --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
    --security-opt "seccomp=${SECCOMP:?path to playwright-seccomp.json}" --shm-size 256m \
    -e CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
    -e BENCH_LABEL="$2" -e BENCH_DELAY="$3" -e BENCH_RATE="${4:-0}" \
    --mount "type=bind,src=$1,dst=/repo,readonly" \
    --mount "type=bind,src=$here,dst=/repo/.briefback/remote-browser-rework/bench,readonly" \
    -w /repo --entrypoint /usr/local/bin/bun clo1015-chromium-bun:latest \
    test "/repo/.briefback/remote-browser-rework/bench/${5:-stream.bench.ts}"
