#!/bin/sh
# Runs one CLO-1013 scenario in a disposable Chromium fixture container.
# Usage: run.sh <path> <scenario> [extra bench args...]
# Needs: image clo1013-bench-chromium (the headless-web-fixture Dockerfile), scratch node_modules with ws and jpeg-js.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
scratch="${CLO1013_SCRATCH:-/tmp/clo1013-scratch}"
path="$1"; scenario="$2"; shift 2
docker run --pull never --rm --init --network none --cap-drop ALL --cap-add SYS_CHROOT \
  --security-opt no-new-privileges --security-opt "seccomp=$scratch/seccomp/playwright-seccomp.json" \
  --shm-size 256m \
  --mount "type=bind,src=$here/bench.mjs,dst=/bench/bench.mjs,readonly" \
  --mount "type=bind,src=$scratch/node_modules,dst=/bench/node_modules,readonly" \
  ${IMAGE:-clo1013-bench-chromium} node /bench/bench.mjs --path="$path" --scenario="$scenario" "$@"
