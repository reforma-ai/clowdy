#!/usr/bin/env bash
# Disposable behavioral fixture for CLO-932. Run from the repository root on macOS.
set -euo pipefail

fixture="$PWD/.briefback/clo-281-browser-automation/research/native-ssh-fixture"
scratch="$(mktemp -d /tmp/clowdy-932.XXXXXX)"
name="clowdy-932-${scratch##*.}"
guest="$scratch/guest"
pids=()
containers=()
network_created=false

cleanup() {
    for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
    for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
    for container in ${containers[@]+"${containers[@]}"}; do docker rm -f "$container" >/dev/null 2>&1 || true; done
    if "$network_created"; then docker network rm "$name" >/dev/null; fi
    rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$guest"
cp "$fixture/serve.cjs" "$guest/serve.cjs"
ssh-keygen -q -t ed25519 -N '' -f "$scratch/client"
cp "$scratch/client.pub" "$guest/authorized_keys"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=remote-a.test \
    -keyout "$guest/tls.key" -out "$guest/tls.crt" 2>"$scratch/openssl.log"

# These images are cached by the development/test workflows. Do not pull or install packages.
host_image="${CLO932_HOST_IMAGE:-clowdy-test-host:latest}"
bun_image="${CLO932_BUN_IMAGE:-oven/bun:1.4.4}"
docker image inspect "$host_image" "$bun_image" --format '{{join .RepoTags ","}} {{.Id}} {{.Architecture}}'
containers+=("$name-bun")
docker create --pull never --name "$name-bun" "$bun_image" >/dev/null
docker cp "$name-bun:/usr/local/bin/bun" "$guest/bun"
docker network create "$name" >/dev/null
network_created=true

free_port() {
    node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
}
http_port="$(free_port)"
tls_port="$(free_port)"
while [[ "$tls_port" == "$http_port" ]]; do tls_port="$(free_port)"; done

start_peer() {
    local label="$1" container="$name-$1" user_port daemon_port host_key
    containers+=("$container")
    docker run --pull never -d --name "$container" --network "$name" --network-alias "remote-$label" \
        --add-host "remote-$label.test:127.0.0.1" -p '127.0.0.1::22' \
        --mount "type=bind,src=$guest,dst=/probe,readonly" \
        -e "MARKER=remote-$label" -e "HTTP_PORT=$http_port" -e "TLS_PORT=$tls_port" \
        --entrypoint /bin/sh "$host_image" -ec '
            mkdir -p /run/sshd
            ssh-keygen -q -t ed25519 -N "" -f /run/probe_host
            /probe/bun /probe/serve.cjs &
            exec /usr/sbin/sshd -D -e -h /run/probe_host \
                -o AuthorizedKeysFile=/probe/authorized_keys -o PubkeyAuthentication=yes \
                -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no \
                -o AllowUsers=clowdy -o AllowTcpForwarding=local -o AllowAgentForwarding=no \
                -o "PermitOpen=localhost:$HTTP_PORT 127.0.0.1:$HTTP_PORT $MARKER.test:$HTTP_PORT $MARKER.test:$TLS_PORT egress.probe.test:$HTTP_PORT" \
                -o PermitTTY=no -o X11Forwarding=no -o StrictModes=no
        ' >/dev/null
    user_port="$(docker port "$container" 22/tcp)"
    user_port="${user_port##*:}"
    for _ in $(seq 1 50); do
        if host_key="$(docker exec "$container" cat /run/probe_host.pub 2>/dev/null)"; then break; fi
        sleep 0.1
    done
    [[ -n "$host_key" ]]
    printf '[127.0.0.1]:%s %s\n' "$user_port" "$host_key" >> "$scratch/known_hosts"
    cat > "$scratch/ssh-$label.conf" <<EOF
Host fixture-$label
    HostName 127.0.0.1
    Port $user_port
    User clowdy
    IdentityFile $scratch/client
EOF
    local ssh_args=(-F "$scratch/ssh-$label.conf" -o IdentitiesOnly=yes -o IdentityAgent=none
        -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o BatchMode=yes -o ConnectTimeout=3)
    local ready=false
    for _ in $(seq 1 30); do
        if ssh "${ssh_args[@]}" -o "UserKnownHostsFile=$scratch/known_hosts" "fixture-$label" true \
            2>"$scratch/ssh-$label.log"; then ready=true; break; fi
        sleep 0.1
    done
    if ! "$ready"; then cat "$scratch/ssh-$label.log"; docker logs "$container"; return 1; fi

    if [[ "$label" == a ]]; then
        printf '[127.0.0.1]:%s %s\n' "$user_port" "$(cat "$scratch/client.pub")" > "$scratch/wrong_hosts"
        if ssh "${ssh_args[@]}" -o "UserKnownHostsFile=$scratch/wrong_hosts" "fixture-$label" true \
            >"$scratch/wrong.log" 2>&1; then
            echo 'Unexpected success with the wrong SSH host key' >&2
            return 1
        fi
        rg -q 'REMOTE HOST IDENTIFICATION HAS CHANGED' "$scratch/wrong.log"
        echo 'PASS SSH refuses a mismatched pinned host key'
        docker exec "$container" sh -c '. /etc/os-release; echo "$PRETTY_NAME $(uname -m)"; /usr/sbin/sshd -V; /probe/bun --version'
    fi

    daemon_port="$(free_port)"
    # Both forwards belong to this one foreground SSH process, with the SOCKS socket in the private scratch directory.
    ssh "${ssh_args[@]}" -o "UserKnownHostsFile=$scratch/known_hosts" -o ExitOnForwardFailure=yes \
        -o ControlMaster=no -o ControlPath=none -o StreamLocalBindMask=0177 -o StreamLocalBindUnlink=no \
        -NT -L "127.0.0.1:$daemon_port:127.0.0.1:$http_port" -D "$scratch/socks-$label" "fixture-$label" &
    pids+=("$!")
    local marker
    marker="$(curl --noproxy '*' --retry 8 --retry-connrefused --retry-delay 1 --max-time 4 --fail --silent \
        "http://127.0.0.1:$daemon_port/marker")"
    [[ "$marker" == "remote-$label" && -S "$scratch/socks-$label" ]]
    printf '%s\n' "$daemon_port" > "$scratch/daemon-$label"
    echo "PASS known-host-checked $label alias carries both the daemon-port marker and a private SOCKS socket"
}

start_peer a
start_peer b
# Change the saved alias after the forwards are live. The established connection must keep reaching A.
sed 's/^Host fixture-b$/Host fixture-a/' "$scratch/ssh-b.conf" > "$scratch/ssh-a.conf"
ssh -F "$scratch/ssh-a.conf" -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes \
    -o "UserKnownHostsFile=$scratch/known_hosts" -o GlobalKnownHostsFile=/dev/null -o BatchMode=yes \
    -o ConnectTimeout=3 -T fixture-a true
containers+=("$name-sink")
docker run --pull never -d --name "$name-sink" --network "$name" --network-alias egress.probe.test \
    --mount "type=bind,src=$guest,dst=/probe,readonly" -e "HTTP_PORT=$http_port" -e MARKER=egress \
    --entrypoint /usr/local/bin/bun "$bun_image" /probe/serve.cjs >/dev/null

scratch="$scratch" bun -e '
    const entries = {
        views: "apps/desktop/scripts/check-browser-views-entry.ts",
        agent: "apps/desktop/src/main/browser/browserAgent.ts",
        proxy: "apps/desktop/src/main/remote/browserSshProxy.ts",
    };
    for (const [name, entry] of Object.entries(entries)) {
        const result = await Bun.build({
            entrypoints: [entry], outdir: process.env.scratch, naming: name + ".cjs",
            target: "node", format: "cjs", external: ["electron"],
        });
        if (!result.success) throw new AggregateError(result.logs, "Fixture bundle failed");
    }
'
binary="$(node -p 'require("electron")')"
peer_ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$name-a")"
sw_vers
ssh -V
export CLO932_DIR="$scratch" CLO932_NAME="$name" CLO932_PEER_IP="$peer_ip" CLO932_HTTP="$http_port" CLO932_TLS="$tls_port"
unset ELECTRON_RUN_AS_NODE
"$binary" "$fixture/electron.cjs" &
electron_pid=$!
pids+=("$electron_pid")
wait "$electron_pid"
