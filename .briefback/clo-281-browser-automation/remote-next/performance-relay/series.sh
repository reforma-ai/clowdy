#!/bin/sh
# CLO-1025 series: interleaved reps of 4 configs on the pinned snapshot. Vite on 5489 must be running from this snapshot.
cd "$(cd "$(dirname "$0")" && pwd)/../../../.." || exit 1
mkdir -p .briefback/clo-281-browser-automation/remote-next/performance-relay/runs
for rep in 1 2 3; do
  for cfg in "stream 0" "stream 150" "legacy 0" "legacy 150"; do
    set -- $cfg
    echo "== mode=$1 delay=$2 rep=$rep $(date +%H:%M:%S)"
    bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=$1 --delay=$2 --rep=$rep --clicks=10 --burst=5 > .briefback/clo-281-browser-automation/remote-next/performance-relay/runs/series-$1-d$2-r$rep.out 2>&1
    echo "exit=$? $(date +%H:%M:%S)"
  done
done
echo SERIES_DONE
