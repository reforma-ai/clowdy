#!/bin/sh
# usage: native.sh <checkout> <label> <delay ms, one way per hop> [bytes per second]
# Runs native.bench.ts from <checkout> on this machine: a disposable relay, worker, origin and proxy client.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
bench="$1/.briefback/remote-browser-rework/bench"
if [ "$bench" != "$here" ]; then
    mkdir -p "$bench"
    cp "$here"/*.ts "$bench"
fi
client=$(mktemp -d)/client.mjs
bun build --target=node --format=esm --outfile="$client" "$bench/native-client.ts" >/dev/null
cd "$1"
BENCH_NODE="${BENCH_NODE:-/opt/homebrew/bin/node}" BENCH_CLIENT="$client" BENCH_LABEL="$2" BENCH_DELAY="$3" BENCH_RATE="${4:-0}" \
    bun test "$bench/native.bench.ts"
