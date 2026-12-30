# Dev release channel and unified server updates

The parent task is `CLO-882`. Its goal is a low-cost Dev release channel and the same managed Linux update controls over SSH and Cloud.

## Decisions

- Publish the current head of `next` once a day at 06:00 in `America/Montevideo` and on demand. Build OTA bundles and Linux x64 and arm64 packages. Skip repeat runs of the same revision and keep the alpha backend deployment independent.
- Keep Stable as the default. Dev uses a dedicated signing key and the `ota-dev` desktop feed. Linux packages use a separate moving `server-dev` announcement and immutable `server-dev-<version>` prereleases. A host or SSH bootstrap can find the latest Dev Linux package even when desktop OTA is ineligible. Both moving feeds use signed `manifest.json`. A release source has an optional `channel: 'dev'`. Its absence means Stable and preserves existing installations. Neither signing key is available to the build step.
- Use the count of all commits reachable from the release commit for new bundles in both channels. A later Stable merge containing a published Dev commit can advance past it. Preserve existing immutable releases and their manifests. The desktop must never start a lower bundle against a database left by a newer daemon.
- Keep the current shell compatibility gate. An incompatible change can still publish Linux packages. A compatible desktop shell must include the selector and public key once through the existing regular release process. The scheduled workflow never builds or publishes a desktop shell.
- Add Stable and Dev under Release channel in About. The chosen feed serves automatic and manual OTA checks. Reuse the existing apply-on-relaunch path. Returning to Stable may wait for a compatible version that can safely supersede a running Dev bundle.
- The installed Linux release selects the server's channel. Both SSH and Cloud use the host's signed release discovery and updater. Initial SSH setup still supplies a signed Linux package. Retire desktop-local compilation of server packages. Existing source installations are unsupported by the managed updater until replaced by a supported package.
- Check and apply are separate. Check uses metadata and works regardless of the Automatic updates toggle. Apply takes the candidate version the user selected, verifies the advertised release again, uses the existing lock and idle admission and reports its outcome across a daemon restart. Automatic updates still control periodic installation.

## Stage 1 — Server updater API

**Task** `CLO-883`

**Depends on** None

- [x] Split signed candidate discovery from download and installation and keep periodic updates on the shared path.
- [x] Expose owner-only check and apply operations through the daemon and its Cloud workspace transport. Use `GET /v1/server-update` for installed and available versions plus persisted update state, and `POST /v1/server-update` with the selected numeric `version` for explicit apply. Return unsupported distinctly and report busy, running, successful and failed operations.
- [x] Reuse the existing installer, admission lock and rollback and ensure its process survives restarting the daemon. Keep Cloud authorization at least as restrictive as the existing preference and keep internal preparation local-only.

**Files** `apps/daemon/server/auto-update-download.ts`, `apps/daemon/server/clowdy-server.sh`, `apps/daemon/server/ctl.ts`, `apps/daemon/src/http/routes.ts` and the server update route authorization and protocol entries in `packages/protocol/src/api.ts` and `packages/protocol/src/backendWorkspace.ts`. Reuse focused daemon and server tests.

**Verify** Run focused daemon/server tests for metadata-only discovery, candidate validation, local and Cloud authorization, idle admission and update results.

**Commits** `c941817c2` implements the host API, Dev release-source contract and managed installer. [Evidence](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/dev-release-channel/stage-1-evidence.md) records the focused suites, disposable systemd launcher check and signed Dev installation over the daemon HTTP API. The integration below also covers the Cloud route.

## Stage 2 — Dev release publication

**Task** `CLO-886`

**Depends on** None for publication. Integrate host feed discovery with Stage 1 before delivery.

- [x] Add the scheduled and manually dispatched workflow with a checkout of `next`, a separate Dev signing and publishing flow, and an early no-op when the revision is already published.
- [x] Extend release source validation and signed package verification for the Dev feed. Keep existing Stable archives and release tags readable. Do not run the shell build or publish a Latest release.
- [x] Document the Dev environment settings, immutable artifact retention and shell compatibility gating.

**Files** `.github/workflows/release-dev.yml` (create), `.github/workflows/release-shell.yml` for the Dev public-key setting in the normal shell release, `apps/desktop/scripts/bundle.ts`, `apps/desktop/scripts/publish-ota.ts`, `apps/desktop/scripts/publish-ota-server.ts`, `apps/daemon/server/auto-update-setting.ts`, `apps/desktop/RELEASING.md` and focused release tests. Stage 1 owns the downloader implementation until its interface is integrated.

**Verify** Focused release tests and a dry-run using test keys. Validate workflow YAML, Dev/Stable key isolation, candidate architecture and immutable tags. Do not publish real releases from this worktree.

**Commits** `4391d1668` publishes the Dev feeds. The worker and independent reviewer passed 37 focused release tests; a coordinator build in Dev mode verified OTA and both Linux packages at version 5201 with the throwaway Dev key. Live publication awaits GitHub settings and integration into the default branch.

## Stage 3 — Desktop Release channel and SSH bootstrap

**Task** `CLO-885`

**Depends on** Stage 2

- [x] Persist and expose a Stable or Dev choice in About. Verify bundles from the selected feed with its own key and retain the running version floor and existing rollback behavior on channel changes.
- [x] Use published Linux artifacts for initial SSH installation. Remove local source build from the desktop flow. Keep the existing standalone project build and install tooling.

**Files** `apps/desktop/src/main/ota.ts`, `apps/desktop/src/main/releaseConfig.ts`, `apps/desktop/src/main/index.ts`, desktop main and preload update bridge, `apps/desktop/src/main/remote/packages.ts`, `apps/desktop/src/main/remote/install.ts`, `apps/desktop/src/main/remote/devPackage.ts`, `packages/app/src/features/settings/AboutPage.tsx` and focused tests.

**Verify** Focused desktop OTA and About tests plus an isolated candidate build. Cover switching back to Stable, persisted preference, signing keys and no unsafe downgrade.

**Commits** `f07f2f1fd` adds the channel preference and signed Dev SSH bootstrap. [Evidence](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/dev-release-channel/stage-3-evidence.md) records the candidate build, focused tests and included launch compatibility decision. A live shell and published feed still need release validation.

## Stage 4 — Common SSH and Cloud controls

**Task** `CLO-884`

**Depends on** Stage 1 for the shared controls and Stage 3 for desktop transport wiring.

- [x] Route check, update and preference controls through one UI to the host updater. Prefer the direct route for a connected SSH/Cloud device and retain Cloud as its other route. Pure SSH and pure Cloud use the same availability and progress states.
- [x] Report unsupported hosts with a reason, reconcile the result after reboot and document current availability. Preserve the running Dev checkout, existing Cloud permissions and connections.

**Files** `packages/app/src/features/backends/ServerAutoUpdateMenu.tsx`, `packages/app/src/features/backends/MachinesPage.tsx`, `packages/app/src/features/backends/RemoteMachineSshRow.tsx`, desktop remote service and IPC, supported locales, `README.md` and `CHANGELOG.md`.

**Verify** Focused device tests, authorized Cloud integration, signed Linux package checks and isolated desktop build. Record any behavior that requires a shell release, published Dev artifacts or live verification.

**Commits** `5eb6e065c` shares the update controls and connects both transports to the host updater. [Evidence](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/dev-release-channel/stage-4-renderer-evidence.md) records 170 Desktop and app tests, 11 daemon tests, the isolated macOS build and the successful Cloud update of a disposable Ubuntu arm64 host. The update installed signed Dev 5201 via systemd, and the client recovered its success after reconnecting.

## Release handoff

Implementation and focused verification are complete on the worktree branch. The scheduled workflow runs from the default branch and builds the current `next` revision. Production availability requires the [Dev signing settings](../../apps/desktop/RELEASING.md), integration into `next` and `main`, and a compatible regular shell release with the Dev public key and SSH bridge. GitHub publication and the running application remain unverified.

## Cloud Linux installation follow-up

**Task** `CLO-890`

The Linux server tab previously emitted a Stable installer URL for every desktop channel. Select the command from the active desktop channel and keep pairing independent of it. Publish a separate Dev entry point from the same installer source so stale Stable scripts cannot consume the Dev command. Verify the announcement, per-version manifest and archive with the dedicated key before a fresh install. Check both Linux architectures, signature and checksum rejection, and the copyable command for both channels.

**Result** The 69 device settings and About tests, app typecheck, localization build, scoped Biome and shell syntax passed. The public installer dry run verified both signed Dev 5201 architectures, rejected altered manifests and archive content, and exercised the Stable checksum path. The generated Dev entry point installed a healthy `systemd` service on disposable Ubuntu arm64 and retained the Dev release source. Publication through GitHub Pages and a live application check remain pending.

## Release channel of the account

**Task** `CLO-1109`

The release channel is a choice of the person, kept by their account. It replaces the earlier decision that the installed Linux package alone selects the server's channel.

### Decisions

- `releaseChannel` joins `devicePreferences.ts` as `clowdy:devices-release-channel`. The account keeps it like the other preferences and the latest choice wins. The backend does not read the values, so it needs no change for the preference itself.
- The Release channel row in About stays the one place to choose it. The desktop app applies it to itself through its bridge, and an app of the person writes it to each managed Linux server they own when it is connected.
- A desktop already on Nightly offers that choice to an account that has none. Stable is the default and is never offered, so it cannot override a Nightly choice.
- A server keeps the choice in `release-channel` beside `auto-update`, so it outlives upgrades. It switches only when its own signed package carries the key of the other channel (`otherPublicKey` in `RELEASE-SOURCE.json`). A client sends the name of a channel and never a key or an address.
- `GET` and `POST /v1/server-release-channel` are owner-only. A host that is not a managed server answers `null`, which counts as delivered. A server without the other key refuses and is asked again at its next connection, by when it may have been updated.
- No downgrade: going back to Stable waits until Stable has a higher version. Automatic updates keeps its meaning, so with it off the choice only decides what a manual check finds.
- Machines shared by someone else, and machines without an account, keep the channel they were installed with.

### Work

- [x] Server: release source with both keys, persisted choice, routes, policy and package signing in both channels.
- [x] App: the preference, delivery to this computer and to servers, the About row and the install command.
- [x] Independent review, docs and changelog.

**Verify** Focused daemon, protocol, release script and app tests, typecheck of the changed packages, Biome, and a rendered About page.

**Result** One commit on the worktree branch (`feat: make the release channel a choice of the account`). Focused app, daemon, protocol and desktop suites and four typechecks passed on a checkout with this change alone. With the real public keys, one server directory found signed Stable 6148, Nightly 6152 and Stable again from the published feeds. An independent review found a switch to Stable during a Nightly download that still installed Nightly, and a stale channel read while the app looks for updates. Both are fixed and tested.

**Open** The number below which automatic updates skip a release that failed or was rolled back is shared by the channels. After a failed Nightly, a server switched to Stable waits for a Stable above that number, while a manual update installs a lower one. A server needs a package with the other key before it can switch, so existing ones take one update on their own channel first. The switch has not run on a live server.
