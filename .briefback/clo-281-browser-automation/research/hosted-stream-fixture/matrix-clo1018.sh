#!/bin/sh
# CLO-1018 matrix: capture thinning versus send-side cap, slow consumer, and a native browser viewer.
# Each run is a fresh disposable Chromium container. Each run's JSON line goes to stdout; the driver
# appends it to $1. Usage: matrix-clo1018.sh <results.jsonl>
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
: > "$out"
run() { "$here/run.sh" "$@" | tail -1 >> "$out"; }
# A. Node viewer (bytes, producer CPU): thinning vs send-side cap at comparable delivered fps.
for rep in 1 2 3; do
  run poll motion --duration=5000
  run stream motion --duration=5000 --every=1
  run stream motion --duration=5000 --every=4
  run stream motion --duration=5000 --every=1 --maxfps=15
  run stream motion --duration=5000 --every=2
  run stream motion --duration=5000 --every=1 --maxfps=30
  run poll scroll --duration=5000
  run stream scroll --duration=5000 --every=1
  run stream scroll --duration=5000 --every=6
  run stream scroll --duration=5000 --every=1 --maxfps=10
done
# B. Node viewer, slow consumer (200 ms per frame): thinning and cap.
for rep in 1 2; do
  run stream motion --duration=8000 --slow=200 --every=4
  run stream motion --duration=8000 --slow=200 --every=1 --maxfps=15
done
# C. Browser viewer (native decode, paint times): visible age, viewer CPU.
for rep in 1 2; do
  run poll click-motion --viewer=browser --clicks=20
  run stream click-motion --viewer=browser --clicks=20 --every=1
  run stream click-motion --viewer=browser --clicks=20 --every=4
  run stream click-motion --viewer=browser --clicks=20 --every=1 --maxfps=15
  run poll motion --viewer=browser --duration=5000
  run stream motion --viewer=browser --duration=5000 --every=1
  run stream motion --viewer=browser --duration=5000 --every=4
  run stream motion --viewer=browser --duration=5000 --every=1 --maxfps=15
done
for rep in 1 2; do
  run poll motion --viewer=browser --duration=8000 --slow=200
  run stream motion --viewer=browser --duration=8000 --slow=200 --every=1
done
echo done
