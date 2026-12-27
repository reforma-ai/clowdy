# CLO-1034 direct SSH daemon proof

Two cases passed with 23 assertions through an enrolled fixture relay, a real OpenSSH port forward and a real SOCKS connection in stock Electron. The fixture sends only the launch identifiers to the authenticated Cloud reservation endpoint. The normal chat command and the returned one-time reference travel through OpenSSH to the daemon. The page also goes through OpenSSH, via the production Desktop SOCKS proxy. Browser commands go through the authenticated Cloud controller.

An ordinary launch opened and read the test page. Another launched into an existing Electron tab, preserved its mutated content, and handed back control. Losing the controller stopped subsequent agent access in both cases. The fixture waits for the worker to advertise its controller before starting Electron and reads the current accessibility state before handoff. An initial test without the readiness wait timed out before its first controller hello.

The fixture supplies Desktop controller identity and panel selection directly and assembles the forwarded command in the test driver. The production transport and retry integration is CLO-1046. The full Desktop app start is also a distinct check. The fixture uses temporary SSH keys, pins the generated host key, binds only to loopback, permits forwarding only to the test site and worker, and stops both SSH processes at teardown.

## Repeat

Use an isolated checkout of `e91d6327a` with the daemon changes listed in `daemon-source.sha256`, the dependencies and generated i18n, and the matching stock macOS Electron. Copy the two scripts from the neighboring `clo-1034-cloud-proof` folder into a temporary directory, naming them `clo1034-ssh.local.test.ts` and `clo1034-cloud-main.local.cjs`. Apply `ssh-fixture.patch` there with `patch -p0`.

Put the patched TypeScript test and the Python helper in `apps/daemon/test/`. Put the patched Electron fixture in `apps/desktop/scripts/`. Run `bun test test/clo1034-ssh.local.test.ts --timeout 40000` in `apps/daemon`. The launcher uses macOS OpenSSH and Python 3. No existing sshd, remote host or application profile is used.
