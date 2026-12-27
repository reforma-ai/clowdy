# Native SSH browsing on an enrolled daemon and backend (CLO-1019)

**Result:** passed at `2fc5a3bdd35c9f95481584b9cc836d9b25e88817`: exit 0, 35 of 35 checks, two consecutive runs. The production source was not patched.

## Layers

| Layer | What ran |
| --- | --- |
| Desktop | Production `createRemoteService` and `createBackendService`, bundled and run on Electron 45.2.1's Node (24.22.1) on macOS 27.3, without a window |
| SSH | OpenSSH_10.6p1 to a throwaway `sshd` on Ubuntu 24.04.5 arm64, with the production arguments and browser carrier |
| Device | Two real daemons from `apps/daemon/scripts/bundle.ts`, each run as an ordinary user in its own container |
| Backend | Real `startBackend` with SQLite and TLS from a disposable certificate authority |
| Egress | A separate container that answers with the caller's address |

Enrollment was the real one: the Desktop paired the device through SSH, the backend then listed it as owned with controller approval on, and the pairing approved the Desktop's credential.

## Checks

- **Egress:** `localhost` and `127.0.0.1` reached the device. The egress server saw the device's address. A Desktop listener on the same port got no request, and a direct control request proved it was listening. A caller without proxy credentials got 407.
- **Refused as `unsupported`:** an owned, connected device without SSH; a saved binding that pointed the SSH connection at the wrong device (refused by the daemon's own answer); an unknown machine; another member's machine; a non-owner who was handed the live SSH carrier.
- **SSH lost under traffic:** a stream and a WebSocket both ended in 32 and 34 ms. The old port answered 503. After the automatic reconnect a new route worked.
- **Machine removed on the backend under traffic:** both flows ended after 5.9 and 6.2 s, the old port answered 503, the device had no open flow left, and the machine could not be opened again. Plain SSH stayed connected.

Active traffic continues until the workspace's next authorization check, scheduled every 10 seconds.

## Differences from the app

- The harness supplies `browserEgress` and `sshBrowserRoute` itself. `apps/desktop/src/main/index.ts` at this commit does not pass them, so the committed app does not offer the route yet.
- `ssh` also got `-F /dev/null`, `IdentitiesOnly=yes` and `IdentityAgent=none`, and the control sockets and data folders were scratch, to keep the person's own SSH setup and Clowdy data out.
- A pass-through stood in for the system keychain, so the throwaway credentials were saved unencrypted in scratch, which the run deletes.
- The device reached the backend through a TCP forwarder on its loopback, so both sides used one backend URL. TLS stayed end to end.

## Not covered

- Chromium as the proxy's client (the native SSH fixture covers it) and the panel (CLO-1008).
- HTTPS pages through this composition, sign-out or a revoked Desktop credential under traffic, and re-enrollment after removal.
- A packaged Linux server install, the deployed Clowdy Cloud service, Windows and agent access.

## Command

Extract the `clo1019-fixture.tar.gz` source attachment from CLO-1019 into `.clo1019/` in a detached clone at the tested commit. Run `bun install --frozen-lockfile` and `bun run --cwd packages/i18n build`. Then run from the clone root:

```sh
clowdy with-lock clo1019-snapshot -- bash .clo1019/run.sh < /dev/null
```

The attachment contains the five fixture scripts. The test generates disposable certificates, SSH keys and enrollment data at runtime.
