# CLO-884 device updater parity evidence

Implementation complete in the assigned T8W2A27H worktree, uncommitted for parent integration. No staging, commit, PR, live UI, update or publication performed.

SSH checkServerUpdate/applyServerUpdate use GET/POST /v1/server-update through the saved environment's connected authenticated tunnel, protected by trusted IPC sender checks. Versions are validated as positive safe integers. Old checkUpdate/update callers delegate to the same host API; no desktop package-push update remains. Initial signed fresh-only SSH installation is preserved. Unused desktop updateProbe and test were removed and its guide reference updated.

Cloud and SSH use one menu. Connected supported SSH takes priority, reconnecting SSH uses authorized Cloud when available, and only one action is shown. Pure Cloud retains online Linux owner authorization. Metadata is requested on menu opening/manual check and polled only during running operations. Polls are serialized, stale responses invalidated around apply, and persisted outcomes loaded after reconnect. Automatic control remains /v1/server-auto-update. Legacy UI dispatch no longer reports installation success. Renderer copy keys moved from main to desktop catalogs; main catalogs have no net changes. README/changelog mark availability awaiting integration and mention native-shell requirement.

## Checks

macOS, Bun package scripts; exit 0 for all:

- apps/desktop: bun run test src/main/remote/service.test.ts src/main/remote/ipc.test.ts src/main/remote/install.test.ts — 84 passed
- packages/app: bun run test src/features/backends/MachinesPage.test.tsx src/features/backends/ServerUpdateMenu.test.tsx — 52 passed
- packages/app: bun run test src/features/remote/EnvironmentsPage.test.tsx — 34 passed
- apps/desktop: bun run typecheck (main and scripts)
- packages/app: bun run typecheck
- packages/i18n: bun run build
- Scoped Biome over changed production/test/catalog paths passed

Independent review found premature legacy success reporting and overlapping slow polls; fixed both. Read-only re-review confirmed fixes with no remaining blocker in scope. Tests cover connected tunnel identity/token/version, invalid/disconnected/reconnected service requests, IPC trusted sender, fresh bootstrap, pure Cloud GET/POST, mixed preferred SSH and reconnect Cloud fallback, one indicator, pending apply and stale completion, and persisted terminal operation reconciliation.

## Integration gaps

The worker did not inspect the live UI or run the full suite. The coordinator's integration checks follow below. The file list reflects the worker's reviewed snapshot before the coordinator added the About release-channel notes to `CHANGELOG.md` and `README.md`.

## Coordinator integration

- Matched all 22 entries in the reviewed source inventory before adding the documentation notes. Reran the three Desktop remote tests (84 passed) and the three app device suites (86 passed). Both commands exited 0.
- `bun test apps/daemon/test/backend-daemon-tunnel.test.ts apps/daemon/test/server-auto-update.test.ts --timeout 20000` ran on macOS: 11 passed, 1 Linux-specific admission test skipped, exit 0. The test exercised Cloud owner access and non-owner rejection with a real backend and daemon.
- `bash /tmp/clowdy-managed-cloud.ng7bdb5l/smoke.sh /tmp/clowdy-managed-cloud.ng7bdb5l /tmp/clowdy-dev-signed.l3B337/out` exited 0. A disposable Ubuntu arm64 host ran a real systemd-managed daemon at 5200 enrolled in a local backend with a confirmed owner client. The authorized Cloud check discovered signed Dev 5201 without fetching its archive. With automatic updates disabled, Cloud POST installed 5201, changed the daemon PID and reconnected. A follow-up Cloud GET reported the same successful operation and installed version 5201. Requests for the release feed and unchanged signed assets were served by a local fixture under a throwaway key. The disposable container was removed.
- `bun run build` exited 0 and produced the unpacked macOS arm64 candidate in `apps/desktop/release/mac-arm64/Clowdy.app`. The candidate was not launched. Visual behavior, Windows execution, GitHub Dev publication and production rollout remain unverified.

## Exact changed files and tested source identity

Base revision: 0074759609d38fd9c363f8b247747f78b7d3b8f6. This evidence file is also part of the delivery.

```text
fedfa9f58b39f8d69a98741e6b47112edc398beb128afe412e5274e155c0106e  CHANGELOG.md
9624be5fc34d6d6f73177f2889f499fd06f2acbb2ba6539dd016ec352b0b178a  README.md
8e3695c92b08c5407953e58e52ffa48d73d53a90772a405b2756400f79054ff9  apps/desktop/AGENTS.md
0602614ce9df19f51a1f6846d5906436aed429b7f5113748c1146d28a03c3558  apps/desktop/src/main/ipc.ts
09c4ffbb1941478ea4764674018679f00feb3ffb792118c7cc4c8786353d3b56  apps/desktop/src/main/remote/install.test.ts
122618a13c9a82ade670385bf2a5ac7f987987e38b697b73564c6cb69b997acc  apps/desktop/src/main/remote/install.ts
6226648d5a72ee6f0dcb046930b8404f923353b6b72874059e75e7695fdef2cc  apps/desktop/src/main/remote/ipc.test.ts
d42381d5e52b7a14f4b5012120fc6c25301b79ce7e546fe2203f8223d8ca6eb4  apps/desktop/src/main/remote/service.test.ts
c5d11914f9376e9c2d4e8b8dc3a4aa26331d5e1685f65d54bc604812d3236f1e  apps/desktop/src/main/remote/service.ts
DELETED  apps/desktop/src/main/remote/updateProbe.test.ts
DELETED  apps/desktop/src/main/remote/updateProbe.ts
09c61d37d00d99fc086334262ffaa042762d42cd4894cb0ae573d6b0938aafa1  apps/desktop/src/preload/index.ts
a246d9a2e19d128a080ef995898ca14e5c4cefd9125624b530aa41a42970cb1e  packages/app/src/bridge/remote.ts
c6800164cb6ac7989ba56107410cbf0a751fd901b3fa898ed07313a7875185a8  packages/app/src/features/backends/MachinesPage.test.tsx
b5aa8c9dc06bbd6f8bc9ea26abedb08fab9ab758a570ac00cf78147a3444882b  packages/app/src/features/backends/MachinesPage.tsx
433add9d4026ac1d1b8eec1e2bef30c559043968b1dcd77d272f9849bd60dc3b  packages/app/src/features/backends/RemoteMachineSshRow.tsx
e30419a5d45241f47a014fbb9e8d27af8ac321e6f679cde0e94669a3b905f26b  packages/app/src/features/backends/ServerAutoUpdateMenu.tsx
8c9d7ae063c00aa942331e6b73fbfcef93976ea41a6c36e9b938d0d0380e3de8  packages/app/src/features/backends/ServerUpdateMenu.test.tsx
7de31498845d088d46bab35289ee895491a6d95d9b3b174e37599ea21d9ea646  packages/app/src/features/remote/EnvironmentCard.tsx
b909b59da6b640efc4fa06a3bc936f4fbea1f60cfcb1088297e26de6afc6586f  packages/i18n/messages/desktop/en.json
5791cc5ceed787deb37146bdd8966677b1124a4a045369b00b713035d80fda37  packages/i18n/messages/desktop/ru.json
c431e7d4b866af716e12d47667972fdd138c50563ebf4ccc4a14679e82b04e62  packages/i18n/messages/desktop/es.json
```
