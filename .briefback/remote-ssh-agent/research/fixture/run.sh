D=/tmp/agent-relay-8bkD; cd "$D"
P() { nohup bun "$D/mac.ts" "$@" > "$D/mac-$1.log" 2>&1 & }
P 47731 "$D/a.sock" 0; P 47732 "$D/a.sock" 20; P 47733 "$D/a.sock" 0 login; P 47734 "$SSH_AUTH_SOCK" 0; P 47735 "$D/a.sock" 15
for p in 47732 47733 47734 47735 47799; do docker exec -d -u worker relay-daemon socat UNIX-LISTEN:/tmp/a$p.sock,fork,mode=600 TCP:host.docker.internal:$p; done
docker exec -d relay-prod /usr/sbin/sshd -D -p 2210 -o LoginGraceTime=10
sleep 1.5
O="-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
W() { local n=$1 s=$2; shift 2; ( b=$(date +%s); docker exec -u worker -e HOME=/home/worker -e SSH_AUTH_SOCK=$s relay-daemon sh -c "$1" > out-$n 2>&1; echo "exit $? in $(( $(date +%s)-b ))s" >> out-$n ) & T+=($!); }
T=()
W login /tmp/agent.sock "ssh $O deploy@prod 'echo LOGGED IN as \$(whoami)'"
W slow20 /tmp/a47732.sock "ssh $O deploy@prod 'echo LOGGED IN'"
W deny /tmp/a47733.sock "ssh $O -o BatchMode=yes deploy@prod true"
W grace /tmp/a47735.sock "ssh $O -p 2210 deploy@prod true"
W offline /tmp/a47799.sock "ssh $O -o BatchMode=yes deploy@prod true"
W secretive /tmp/a47734.sock "ssh-add -l | awk '{print \$1, \$NF}'"
W gitsign /tmp/a47733.sock 'cd $(mktemp -d) && git init -q . && git -c user.name=t -c user.email=t@example.invalid -c gpg.format=ssh -c user.signingkey=/home/worker/k.pub commit -q -S --allow-empty -m x && git cat-file commit HEAD | grep -c "BEGIN SSH SIGNATURE"'
W askpass /tmp/none "printf '#!/bin/sh\necho \"PROMPT: \$1\" >> /tmp/prompts\necho hunter2\n' > /tmp/ask; chmod 700 /tmp/ask; SUDO_ASKPASS=/tmp/ask sudo -A whoami; SSH_ASKPASS=/tmp/ask SSH_ASKPASS_REQUIRE=force ssh $O -o PubkeyAuthentication=no worker@prod whoami; cat /tmp/prompts"
W hop2 /tmp/agent.sock "sleep 3; ssh -A $O deploy@prod 'ssh $O deploy@localhost echo SECOND HOP OK'"
wait "${T[@]}"
for f in out-*; do echo "== $f"; cat "$f"; done
for f in mac-*.log; do echo "== $f"; grep -v '^MSG' "$f"; done
