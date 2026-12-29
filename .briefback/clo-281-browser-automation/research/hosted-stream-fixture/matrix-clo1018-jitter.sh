#!/bin/sh
# CLO-1018 visible-latency rerun with jittered click spacing (400-800 ms), so clicks do not
# phase-lock with the as-shipped poll's period. Two repetitions per path and thinning setting.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
run() { "$here/run.sh" "$@" | tail -1 >> "$out"; }
for rep in 1 2; do
  run poll click-motion --viewer=browser --clicks=20 --jitter
  run stream click-motion --viewer=browser --clicks=20 --every=1 --jitter
  run stream click-motion --viewer=browser --clicks=20 --every=4 --jitter
  run stream click-motion --viewer=browser --clicks=20 --every=1 --maxfps=15 --jitter
done
echo done
