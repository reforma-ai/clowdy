#!/usr/bin/env bash
# Disposable feasibility fixture for CLO-1010 (Native Desktop browser over Cloud, zero SSH).
# Run from the repository root on macOS:
#   clowdy with-lock tests -- bash .briefback/clo-281-browser-automation/research/cloud-browser-fixture/run.sh
set -euo pipefail

fixture="$PWD/.briefback/clo-281-browser-automation/research/cloud-browser-fixture"
scratch="$(mktemp -d /tmp/clowdy-1010.XXXXXX)"
name="clowdy-1010-${scratch##*.}"
containers=()
pids=()
network_created=false

cleanup() {
    for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
    for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
    for container in ${containers[@]+"${containers[@]}"}; do docker rm -f "$container" >/dev/null 2>&1 || true; done
    if "$network_created"; then docker network rm "$name" >/dev/null 2>&1 || true; fi
    rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/certs" "$scratch/state" "$scratch/work"

# Generate disposable CA + leaf certificates for relay.clowdy.test/127.0.0.1 and remote-worker.test.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=clowdy-1010-ca \
    -keyout "$scratch/certs/ca.key" -out "$scratch/certs/ca.crt" 2>"$scratch/openssl.log"

cat > "$scratch/certs/relay.ext" <<'EOF'
subjectAltName=DNS:relay.clowdy.test,DNS:localhost,IP:127.0.0.1
extendedKeyUsage=serverAuth
EOF
openssl req -newkey rsa:2048 -nodes -subj /CN=relay.clowdy.test \
    -keyout "$scratch/certs/relay.key" -out "$scratch/certs/relay.csr" 2>>"$scratch/openssl.log"
openssl x509 -req -in "$scratch/certs/relay.csr" -CA "$scratch/certs/ca.crt" -CAkey "$scratch/certs/ca.key" \
    -CAcreateserial -out "$scratch/certs/relay.crt" -days 1 -extfile "$scratch/certs/relay.ext" 2>>"$scratch/openssl.log"

cat > "$scratch/certs/worker.ext" <<'EOF'
subjectAltName=DNS:remote-worker.test
extendedKeyUsage=serverAuth
EOF
openssl req -newkey rsa:2048 -nodes -subj /CN=remote-worker.test \
    -keyout "$scratch/certs/worker.key" -out "$scratch/certs/worker.csr" 2>>"$scratch/openssl.log"
openssl x509 -req -in "$scratch/certs/worker.csr" -CA "$scratch/certs/ca.crt" -CAkey "$scratch/certs/ca.key" \
    -CAcreateserial -out "$scratch/certs/worker.crt" -days 1 -extfile "$scratch/certs/worker.ext" 2>>"$scratch/openssl.log"

# Cached Bun image only (no pull, no external network).
bun_image="${CLO1010_BUN_IMAGE:-oven/bun:1.4.4}"
docker image inspect "$bun_image" --format '{{join .RepoTags ","}} {{.Id}} {{.Architecture}}'

# Build disposable adapted bundles into $scratch without touching any repository files.
CLO1010_DIR="$scratch" bun "$fixture/adapter.ts"
cp "$scratch/relay.js" "$scratch/worker.js" "$scratch/worker-legacy.js" "$scratch/egress.js" "$scratch/work/"

free_port() {
    node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
}
http_port="$(free_port)"
tls_port="$(free_port)"
while [[ "$tls_port" == "$http_port" ]]; do tls_port="$(free_port)"; done
disallowed_port="$(free_port)"
while [[ "$disallowed_port" == "$http_port" || "$disallowed_port" == "$tls_port" ]]; do disallowed_port="$(free_port)"; done

docker network create "$name" >/dev/null
network_created=true

# 1. Disposable collaboration relay (real startBackend + SQLite BackendStore, TLS, no SSH).
relay_container="$name-relay"
containers+=("$relay_container")
docker run --pull never -d --name "$relay_container" --network "$name" --network-alias relay.clowdy.test \
    -p '127.0.0.1::8443' \
    --mount "type=bind,src=$scratch/work,dst=/work,readonly" \
    --mount "type=bind,src=$scratch/certs,dst=/certs,readonly" \
    --mount "type=bind,src=$scratch/state,dst=/state" \
    -e RELAY_PORT=8443 \
    --entrypoint /usr/local/bin/bun "$bun_image" /work/relay.js >/dev/null

relay_port="$(docker port "$relay_container" 8443/tcp)"
relay_port="${relay_port##*:}"

# 2. Separate controlled egress probe container (no published ports).
egress_container="$name-egress"
containers+=("$egress_container")
docker run --pull never -d --name "$egress_container" --network "$name" --network-alias egress.probe.test \
    --mount "type=bind,src=$scratch/work,dst=/work,readonly" \
    -e "HTTP_PORT=$http_port" \
    --entrypoint /usr/local/bin/bun "$bun_image" /work/egress.js >/dev/null

# 3. Enrolled worker device container (outbound WebSocket ONLY, ZERO published ports, ZERO SSH).
# Strict explicit fixture target allowlist prevents opening an unrestricted proxy.
allow_targets="localhost:$http_port,127.0.0.1:$http_port,remote-worker.test:$http_port,remote-worker.test:$tls_port,egress.probe.test:$http_port"
worker_container="$name-worker-a"
containers+=("$worker_container")
docker run --pull never -d --name "$worker_container" --network "$name" --network-alias worker-a \
    --add-host "remote-worker.test:127.0.0.1" \
    --mount "type=bind,src=$scratch/work,dst=/work,readonly" \
    --mount "type=bind,src=$scratch/certs,dst=/certs,readonly" \
    --mount "type=bind,src=$scratch/state,dst=/state" \
    -e WORKER_ROLE=worker-a \
    -e MARKER=remote-worker \
    -e "HTTP_PORT=$http_port" \
    -e "TLS_PORT=$tls_port" \
    -e "CLOWDY_1010_ALLOW_TARGETS=$allow_targets" \
    --entrypoint /usr/local/bin/bun "$bun_image" /work/worker.js >/dev/null

# 4. Unmodified legacy production worker (does not advertise browser-tcp) to prove capability negotiation.
legacy_container="$name-worker-legacy"
containers+=("$legacy_container")
docker run --pull never -d --name "$legacy_container" --network "$name" --network-alias worker-legacy \
    --mount "type=bind,src=$scratch/work,dst=/work,readonly" \
    --mount "type=bind,src=$scratch/certs,dst=/certs,readonly" \
    --mount "type=bind,src=$scratch/state,dst=/state" \
    -e WORKER_ROLE=worker-legacy \
    --entrypoint /usr/local/bin/bun "$bun_image" /work/worker-legacy.js >/dev/null

# Wait for relay-ready.json (both workers paired + Alice client trust confirmed).
ready=false
for _ in $(seq 1 200); do
    if [[ -f "$scratch/state/relay-ready.json" ]]; then
        ready=true
        break
    fi
    sleep 0.1
done
if ! "$ready"; then
    echo "Relay did not become ready" >&2
    echo "--- relay logs ---" >&2
    docker logs "$relay_container" >&2 || true
    echo "--- worker-a logs ---" >&2
    docker logs "$worker_container" >&2 || true
    echo "--- worker-legacy logs ---" >&2
    docker logs "$legacy_container" >&2 || true
    exit 1
fi

worker_ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$worker_container")"
relay_ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$relay_container")"
binary="$(node -p 'require("electron")')"
sw_vers
echo "Electron: $(node -p 'require("./node_modules/electron/package.json").version')"
echo "Worker IP: $worker_ip | Relay IP: $relay_ip | Relay port: $relay_port | HTTP port: $http_port | TLS port: $tls_port"

export CLO1010_DIR="$scratch"
export CLO1010_RELAY_PORT="$relay_port"
export CLO1010_HTTP_PORT="$http_port"
export CLO1010_TLS_PORT="$tls_port"
export CLO1010_DISALLOWED_PORT="$disallowed_port"
export CLO1010_WORKER_CONTAINER="$worker_container"
export CLO1010_WORKER_IP="$worker_ip"
export CLO1010_RELAY_IP="$relay_ip"

unset ELECTRON_RUN_AS_NODE
"$binary" "$fixture/electron.cjs" &
electron_pid=$!
pids+=("$electron_pid")
wait "$electron_pid"
