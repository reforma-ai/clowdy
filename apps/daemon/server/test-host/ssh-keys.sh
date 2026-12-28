#!/usr/bin/env bash
# Two Docker devices that can log in to each other only with the SSH keys of this Mac, to try "SSH keys from this Mac" by hand.
#
#   ssh-keys.sh up [first] [second]     add the test login to both devices (default clowdy-linux-1 clowdy-linux-2)
#   ssh-keys.sh log [first] [second]    who logged in, and who was turned away
#   ssh-keys.sh down [first] [second]   remove it again
#
# The devices are hosts of `host.sh` with Clowdy installed and paired. On the first one `ssh docker-2` then logs in to the second as `deploy`, and `ssh docker-1`
# the other way round. This is a second sshd, on port 2200 and with a host key of its own: hosts built from one image share the key of the first, so a Mac cannot
# tell them apart. The device's own sshd, accounts and keys are not touched.
set -euo pipefail

cmd="${1:-}"
hosts=("${2:-clowdy-linux-1}" "${3:-clowdy-linux-2}")
network=clowdy-ssh-keys
lab=/etc/clowdy-ssh-keys
unit=clowdy-ssh-keys.service
client=/etc/ssh/ssh_config.d/clowdy-ssh-keys.conf

up() {
    local keys known='' i host name
    # Public halves only. A private key never goes to a device.
    keys="$(ssh-add -L)" || { echo "The SSH agent of this Mac has no keys (ssh-add -L)" >&2; exit 1; }

    docker network inspect "$network" >/dev/null 2>&1 || docker network create "$network" >/dev/null
    for i in 0 1; do
        host="${hosts[$i]}" name="docker-$((i + 1))"
        docker network disconnect "$network" "$host" >/dev/null 2>&1 || true
        docker network connect --alias "$name" "$network" "$host"
        docker exec -i -e "NAME=$name" -e "LAB=$lab" -e "UNIT=$unit" "$host" bash -s <<'EOF'
set -euo pipefail
id deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash deploy
printf 'PS1="deploy@%s:\\w\\$ "\necho "You are in %s as deploy"\n' "$NAME" "$NAME" > /home/deploy/.bash_profile
touch /home/deploy/.hushlogin
mkdir -p "$LAB"
[ -f "$LAB/host_key" ] || ssh-keygen -q -t ed25519 -N '' -C "$NAME" -f "$LAB/host_key"
cat > "$LAB/sshd_config" <<CONF
Port 2200
HostKey $LAB/host_key
AuthorizedKeysFile $LAB/authorized_keys
AllowUsers deploy
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
PidFile none
LogLevel VERBOSE
CONF
cat > "/etc/systemd/system/$UNIT" <<CONF
[Unit]
Description=Test login for the SSH keys of a Mac
After=network.target
[Service]
ExecStart=/usr/sbin/sshd -D -f $LAB/sshd_config
Restart=on-failure
[Install]
WantedBy=multi-user.target
CONF
EOF
        docker exec -i "$host" sh -c "cat > $lab/authorized_keys" <<<"$keys"
        docker exec "$host" sh -c "systemctl daemon-reload && systemctl enable -q $unit && systemctl restart $unit"
        known+="[$name]:2200 $(docker exec "$host" cut -d' ' -f1,2 "$lab/host_key.pub")"$'\n'
    done

    for i in 0 1; do
        docker exec -i "${hosts[$i]}" sh -c "cat > $lab/known_hosts" <<<"$known"
        docker exec -i "${hosts[$i]}" sh -c "cat > $client" <<EOF
Host docker-1 docker-2
    User deploy
    Port 2200
    GlobalKnownHostsFile $lab/known_hosts
    StrictHostKeyChecking yes
EOF
        echo "docker-$((i + 1))  ${hosts[$i]}  $(docker exec "${hosts[$i]}" ssh-keygen -lf "$lab/host_key.pub" | cut -d' ' -f2)"
    done
}

case "$cmd" in
    up) up ;;
    log)
        for i in 0 1; do
            echo "docker-$((i + 1)):"
            docker exec "${hosts[$i]}" journalctl -u "$unit" -o short --no-pager -n 200 |
                grep -E 'Accepted|Connection closed by authenticating|Disconnected from authenticating' || echo "  nobody yet"
        done
        ;;
    down)
        for host in "${hosts[@]}"; do
            docker exec "$host" sh -c "systemctl disable -q --now $unit; rm -rf /etc/systemd/system/$unit $lab $client; systemctl daemon-reload; userdel -rf deploy" 2>/dev/null || true
            docker network disconnect "$network" "$host" 2>/dev/null || true
        done
        docker network rm "$network" >/dev/null 2>&1 || true
        ;;
    *)
        echo "usage: ssh-keys.sh up|log|down [first] [second]" >&2
        exit 2
        ;;
esac
