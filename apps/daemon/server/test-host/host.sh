#!/usr/bin/env bash
# A throwaway Linux host (Ubuntu, systemd, sshd) in Docker for checking the remote daemon end to end.
#
#   host.sh up [name] [port]   build the image, start the host, print how to reach it
#   host.sh down [name]        remove it
#   host.sh ssh <name> <port> <command...>  ssh into it as the `clowdy` user
#
# The key and the known_hosts of the host live in $CLOWDY_TEST_HOST_DIR (default /tmp/clowdy-test-host/<name>).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
cmd="${1:-up}"
name="${2:-clowdy-test-host}"
port="${3:-2222}"
dir="${CLOWDY_TEST_HOST_DIR:-/tmp/clowdy-test-host}/$name"

case "$cmd" in
    up)
        mkdir -p "$dir"
        [ -f "$dir/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$dir/id_ed25519" -C "$name"
        docker build -q -f "$here/Dockerfile" --build-arg "PUBKEY=$(cat "$dir/id_ed25519.pub")" -t "$name" "$dir" >/dev/null
        docker rm -f "$name" >/dev/null 2>&1 || true
        docker run -d --name "$name" --privileged --cgroupns=host --tmpfs /run --tmpfs /run/lock \
            -v /sys/fs/cgroup:/sys/fs/cgroup:rw -p "127.0.0.1:$port:22" "$name" >/dev/null
        for _ in $(seq 1 30); do
            state="$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)"
            [ "$state" = running ] && break
            sleep 1
        done
        # A user manager that outlives the ssh session (what the installer asks for itself, which a bare container may refuse).
        docker exec "$name" loginctl enable-linger clowdy
        docker exec "$name" loginctl enable-linger root || true
        rm -f "$dir/known_hosts"
        echo "host:        clowdy@127.0.0.1 port $port"
        echo "identity:    $dir/id_ed25519"
        echo "known_hosts: $dir/known_hosts (empty: the host key is not trusted yet)"
        echo "arch:        $(docker exec "$name" uname -m)"
        echo "shell:       ssh -i $dir/id_ed25519 -p $port -o UserKnownHostsFile=$dir/known_hosts -o StrictHostKeyChecking=accept-new clowdy@127.0.0.1"
        ;;
    down)
        docker rm -f "$name" >/dev/null
        ;;
    ssh)
        shift 3 || shift $#
        exec ssh -i "$dir/id_ed25519" -p "$port" -o "UserKnownHostsFile=$dir/known_hosts" -o StrictHostKeyChecking=accept-new -o BatchMode=yes clowdy@127.0.0.1 "$@"
        ;;
    *)
        echo "usage: host.sh up|down|ssh [name] [port]" >&2
        exit 2
        ;;
esac
