#!/bin/sh
# Runs the CLO-1013 matrix, interleaving the two paths per repetition. Appends JSON lines to $1.
# Each run is a fresh disposable Chromium container. Usage: matrix.sh <results.jsonl>
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
record() {
  result="$("$here/run.sh" "$@")"
  printf '%s\n' "$result" | tail -n 1 >> "$out"
}

for rep in 1 2 3; do
  for path in poll stream; do
    record "$path" idle --duration=10000
    record "$path" scroll --duration=5000
    record "$path" motion --duration=5000
  done
done
for rep in 1 2; do
  for path in poll stream; do
    record "$path" click --clicks=20
    record "$path" click-motion --clicks=20
    record "$path" slow --slow=200 --duration=8000
  done
done
echo done
