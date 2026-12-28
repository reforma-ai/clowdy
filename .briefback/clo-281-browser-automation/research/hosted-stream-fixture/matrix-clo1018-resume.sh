#!/bin/sh
# Resumes the CLO-1018 matrix after an interruption: appends only the missing cases to the
# existing results file ($1); the runs before the interruption are kept as they are.
# Missing from the first pass: browser-viewer click-motion (every4, cap15, rep 2 of poll and
# stream every1), browser-viewer motion for each path, browser slow consumer, and one node
# poll scroll (rep 3, which failed). Each run is a fresh disposable Chromium container.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
run() { "$here/run.sh" "$@" | tail -1 >> "$out"; }
run stream click-motion --viewer=browser --clicks=20 --every=4
run stream click-motion --viewer=browser --clicks=20 --every=1 --maxfps=15
run poll click-motion --viewer=browser --clicks=20
run stream click-motion --viewer=browser --clicks=20 --every=1
run poll motion --viewer=browser --duration=5000
run stream motion --viewer=browser --duration=5000 --every=1
run stream motion --viewer=browser --duration=5000 --every=4
run stream motion --viewer=browser --duration=5000 --every=1 --maxfps=15
run poll motion --viewer=browser --duration=8000 --slow=200
run stream motion --viewer=browser --duration=8000 --slow=200 --every=1
run poll scroll --duration=5000
echo done
