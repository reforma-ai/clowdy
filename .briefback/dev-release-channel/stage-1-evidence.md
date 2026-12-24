# Stage 1 evidence — CLO-883

Implemented in /Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy on kachurun/devices; uncommitted for coordinator delivery. No staging, commit, deployment, PR, or live-server changes.

Owner-only GET /v1/server-update returns supported status, installed and available versions, persisted operation, and discoveryError when metadata is unavailable. POST accepts only {version}; revalidates signed metadata and dispatches the existing managed installer. Shell records running/successful/failed/busy results with operation identity, timestamps and updater PID. Explicit apply ignores the periodic preference and retains installation lock, idle admission, verified artifact checks and rollback. Systemd hosts launch a separate transient user unit; background hosts use detached execution. The daemon unit now retains custom environment-file paths. Stale operations recognize dead, zombie and reused installer PIDs after a launch grace period.

Stable discovery is preserved. Dev uses only server-dev/manifest.json and server-dev-<version> immutable manifests/archives, without Stable fallback or desktop OTA eligibility.

## Focused checks

All commands run on macOS in the stated worktree; exit 0 unless noted.

- `bun test apps/daemon/server/ctl.test.ts apps/daemon/server/clowdy-server.test.ts --timeout 20000`: 71 passed, 1 platform skip. After ctl record typing, `bun test apps/daemon/server/ctl.test.ts --timeout 20000`: 15 passed
- `sh -n apps/daemon/server/clowdy-server.sh`: passed
- `bun test apps/daemon/server/auto-update-download.test.ts apps/daemon/test/server-auto-update.test.ts apps/daemon/test/backend-daemon-tunnel.test.ts --timeout 20000`: 17 passed, 1 Linux admission skip
- Final downloader additions: `bun test apps/daemon/server/auto-update-download.test.ts --timeout 20000`: 9 passed, including metadata-only discovery, stale selection, independent Dev download and no Stable fallback
- `bun run test src/backendWorkspace.test.ts` from packages/protocol: 241 passed
- `bun test apps/daemon/server/auto-update-background.test.ts apps/daemon/server/unit.test.ts apps/daemon/test/actor-isolation.test.ts --timeout 20000`: launcher and actor isolation passed; two unit output expectations initially failed after preserving custom env path. Corrected those expectations and reran `bun test apps/daemon/server/unit.test.ts --timeout 20000`: 14 passed
- `bun run typecheck` from apps/daemon: passed before final Dev feed addition; final rerun recorded in task comment
- Scoped `bunx biome check` on all Stage 1 source/test paths: passed; final downloader source/test scoped check/write passed

Independent read-only review identified cgroup restart survival, timeout, offline result visibility, stale PID and custom env path defects; all fixed and re-reviewed with no remaining production blocker. Final Dev feed delta also independently reviewed and passed.

## Gaps

The coordinator verified the source hashes below and built the real `launchServerUpdate` into a scratch harness. On a disposable Ubuntu 24.04 arm64 systemd container, a user service invoked the launcher. The transient update service checked the arguments and environment, stopped the calling daemon fixture, confirmed its PID exited, wrote its completion record and restarted the daemon fixture. The completion record and `systemctl --user is-active` checks passed. This proves cgroup survival with real systemd. It does not install a release.

The coordinator also verified a managed Dev update from 5200 to 5201 on a fresh, disposable Ubuntu 24.04 arm64 systemd host. The 5201 OTA and server packages came from the production build and signing scripts in Dev mode, with a throwaway key and the host updater from `c941817c2`. A scratch preload in the baseline runtime served the fixture manifests and package bytes for the exact Dev feed URLs without GitHub access. Loopback traffic used the normal HTTP implementation. The managed service ran with Automatic updates off.

The initial fixture run (`/tmp/clowdy-managed-http.33Fl7P/smoke.sh`) exited 1 because its preload also intercepted the daemon's loopback health request. The coordinator corrected the fixture to allow loopback and restarted only the disposable daemon. `bash /tmp/clowdy-managed-http.33Fl7P/continue.sh` exited 0. It checked that GET discovered 5201 without fetching the package, POST accepted the selected version, the daemon PID changed, and GET returned the persisted successful operation and installed version 5201 after restart.

Live GitHub feed configuration and publication, a package installation over a real enrolled Cloud connection, x64 execution and flock contention remain unverified. No user host or running desktop app was changed.

New standalone tests cover distinct behaviors absent from neighboring tests: metadata-only discovery, stale selected candidates, Dev feed isolation, managed service dispatch and unsupported-host HTTP input rejection. Existing actor, Cloud tunnel and protocol authorization tests were extended.

## Tested source identity

Base revision: 0b91bfa57da1e57ab9e86aa5bd408ed56819a448. These files were uncommitted at check time; unrelated concurrent Stage 2 changes are excluded from this hash list.

```text
b5f3db090d773d50e03aad780df86788bf9458ca4b639dc7d7437c1c6fb9e294  apps/daemon/server/auto-update-background.ts
8799a15e762c7dab2b36a3a0800c40299af9d9a09c6d3829824dff6ab39e68d4  apps/daemon/server/auto-update-background.test.ts
94f76ca28834c7be789a925bcfa4af11b6bac1a68276cc8263f1c8d983f055d0  apps/daemon/server/auto-update-download.ts
2f0c4ddecbf7dbfccb9e33facd34b4dffcb0b519209b9d0fa223d9057ec83630  apps/daemon/server/auto-update-download.test.ts
f2a4026456e8b8ab0645401ceb3c49fcb24509dba7e465be8ec8fe91d62d165f  apps/daemon/server/server-update.ts
373b488e8f8b001ea046d6768d746db31e9c604673af27d86ac0e3deb95fd219  apps/daemon/server/ctl.ts
63e7b8afc20bac024a2f342407cf13b1117834d672d6078fccd36b938a0e2b72  apps/daemon/server/ctl.test.ts
4d56fe22c0e21f1b72cd251b6db9df69008d71490981cd0955b23d77aee380b4  apps/daemon/server/clowdy-server.sh
99683d3f805b208f912ed08a52bfc9eb33af847d25b327c32b8ec37515545e66  apps/daemon/server/clowdy-server.test.ts
cfa45c89b43b6457928a5a285ff716388d0f953e2b501a8b04ed65691c1bee1f  apps/daemon/server/unit.ts
33956cc12a36d889d58fd2c589c8bc7be47d8cd97fc0ad13b83ec2aa7b00b4c0  apps/daemon/server/unit.test.ts
06f9de67d635617efba14bff74cba1ef40ae112b7dd5d3ecfb525ed095bdc9a7  apps/daemon/src/http/routes.ts
6f302435b0239e4cecb7804c924a2835dbc1da337b685f5342b6a238e06c9d54  apps/daemon/test/actor-isolation.test.ts
fb23276723e51044b12ffcdff178e3914971a8f7a34d437cbf868adc97342cbb  apps/daemon/test/backend-daemon-tunnel.test.ts
ee614b13d0add0fd22497b6091ff26e06d1c84e3db94a70bd27904ffeb432102  apps/daemon/test/server-auto-update.test.ts
e198b1f8c5081b8dea7bb5ef2901d31c864818f4cec77dc0e8403c9f6a80d669  packages/protocol/src/api.ts
df28f6874d050517d7dbaee22c8c900f1ec4e6f873aaf6b0addd8d6605f7201d  packages/protocol/src/backendWorkspace.ts
b55400bca3e87efe25d0041b638840aa1d7c4b57cfe3b976fe79a609e4a151bb  packages/protocol/src/backendWorkspace.test.ts
```
