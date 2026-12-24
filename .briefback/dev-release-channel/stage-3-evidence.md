# Stage 3 evidence — CLO-885

Working directory: `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy`.
Base checked revision: `0b91bfa57da1e57ab9e86aa5bd408ed56819a448`, with the following uncommitted Stage 3 changes. Other agents' staged and working changes were not staged or committed by this worker.

## Changes

- `apps/desktop/src/main/releaseConfig.ts` and `scripts/build.ts`: Stable default, separate built-in Dev public key, selected `ota-dev` feed, retained local test feed.
- `apps/desktop/src/main/ota.ts`: selected network verification key; both built-in keys accepted for retained cached bundles; serialized switching drains stale downloads and clears pending old-channel activation; version/compatibility floors preserved; Dev feed-only bootstrap; conflicting signed contents at the same numeric version rejected rather than reused or overwritten.
- `apps/desktop/src/main/releaseChannel.ts`, `index.ts`, `ipc.ts`, `src/preload/index.ts`, and `packages/app/src/bridge/bridge.ts`: persisted channel, trusted-sender/value validation, serialized preference changes, update-status propagation and fresh SSH source changes.
- `packages/app/src/features/settings/AboutPage.tsx`: shared Select/List components for Stable/Dev, follows pushed status and existing relaunch apply flow. English, Spanish and Russian descriptions added.
- `apps/desktop/src/main/remote/packages.ts`, `install.ts`, `service.ts`: signed Dev `server-dev/manifest.json` discovery followed by immutable `server-dev-<version>` manifests/archive; matching protocol and bundle floor; no Stable fallback. Existing Stable legacy source remains. Desktop-local build capability and unused `devPackage.ts` removed; standalone scripts unchanged.

## Checks

All commands below exited 0 in this worktree:

- Desktop `bun run test src/main/ota.test.ts src/main/releaseConfig.test.ts`: 76 passed
- Desktop focused remote packages/install/service suites: 79 passed; packages rerun after announcement-size fix: 10 passed
- Desktop `bun run test src/main/ipc.test.ts src/main/releaseChannel.test.ts`: 39 passed
- App `bun run test src/features/settings/AboutPage.test.tsx`: 16 passed
- Desktop `bun run typecheck`: passed
- Scoped Biome and `git diff --check`: passed
- Root `bun run build`: isolated macOS arm64 unpacked candidate built, exit 0; no application launched

Persistence has a new focused suite because no existing release-channel preference interface existed. About extends its existing suite. OTA and SSH tests extend existing fixtures for switching, signing, cache collisions and bootstrap.

Independent read-only review found and verified fixes for stale pending activation, Dev bootstrap requiring Stable assets, concurrent preference writes, signed announcement size, and cross-channel equal-version cache collision. Final review passed with no remaining consequential defects.

## Limits

No full repository suite, Windows execution, real published Dev feed, installed app launch, or live daemon/database migration check. Visual review explicitly disabled. Scheduled publication and host updater/protocol are other stages. The candidate is a local build without production signing configuration; real channel availability requires a regular shell built with the release repository and trusted keys. No staging, commit, PR or publication performed.

## Coordinator integration

Commit `f07f2f1fd` includes a narrow guard that hides the channel control when the packaged shell has no configured Dev feed and key. Such builds use the Stable network configuration and retain compatible cache entries signed by a built-in key. Independent review passed. On the integrated files, focused OTA, configuration, preference and IPC tests passed (115), as did scoped Biome and diff checks. A concurrent `DraftChat.tsx` edit briefly blocked a rerun of desktop typechecking. [Stage 4 integration](stage-4-renderer-evidence.md) verified desktop typechecking and built the combined macOS candidate successfully.
