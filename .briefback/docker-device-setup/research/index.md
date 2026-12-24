# Docker device setup

The desktop trace names Docker 1's machine ID, verified with `clowdy-server machine memberships` in `clowdy-linux-1`. Desktop's `InteractiveBackendPool` sends the ensure request via WebSocket. The backend handles that route in `apps/daemon/src/backend/server.ts` over HTTP, with a 130-second worker wait. The web bridge already uses HTTP.

On Docker 1, the daemon's root account has Git 2.43 and OpenSSH. The Space folder API returned `git@github.com:reforma-ai/clowdy.git`. A noninteractive request to that remote failed with `Host key verification failed` on Docker 1. The public HTTPS remote cloned successfully, including the `kachurun/devices` branch shown in the web screenshot. Docker 1 now maps the Space folder to `/root/Clowdy/clowdy`, a checkout cloned over HTTPS. The original SSH remote remains configured on the Space. The web screenshot shows Macbook Pro in the picker, which does not establish which worker returned the error.

The per-user Linux package supplies Bun and ripgrep. Its installer only warns about missing Git, and the SSH/public bootstrap paths require unpacking tools before the package's script can run.
