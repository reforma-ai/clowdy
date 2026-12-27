# One code path for every device

**Task:** `CLO-984`

**Goal:** A feature works the same on this computer and on any other device, because both are a connection to a daemon. Branches stay only where the difference is real: programs of this computer's operating system, authorization, and offline state.

**Research:** [stores and transport](research/stores-and-transport.md), [sidebar and chat](research/sidebar-and-chat.md), [settings and setup](research/settings-and-setup.md), [panel and features](research/panel-and-features.md), [daemon and relay](research/daemon-and-relay.md). Finding IDs below point into these files with the prefixes `ST`, `SC`, `SE`, `PA` and `DR`. Everything there was read, not reproduced: write a failing test before fixing a behavior bug.

## Decisions

1. **Relay policy.** Unknown commands stay denied. The list of commands becomes one exhaustive typed record over every command type: `owner`, `member`, or local-only with a reason. A new command does not compile without a decision. Every refusal carries the `requestId`, so the client shows the reason once and does not resend.
2. **Settings of a daemon belong to that daemon.** Delegation, worktree start, Autopilot profiles, chat titles, keep awake, archive retention and database are read and written on the chosen device, owner only. Shutdown, update preparation, pairing, client trust and browser control stay local.
3. **A chosen device is never replaced.** Offline, connecting or failed shows that state with Retry. A default applies only when nothing was chosen.
4. **Remove folder** acts on the project of the chosen device, exactly as it does here today. It does not remove the folder from the Space for everyone.
5. **Rename Space.** A Space in the account is renamed in the account, for every device, by someone who may edit it. A Space in no account is renamed on its daemon.
6. **A Git remote is needed to clone, not to use.** A folder that is already on the device can always be picked there.
7. **This computer is a device like the others in lists**, also for a Space that is not set up here. Choosing it opens folder placement; a clone never starts silently.
8. **Unchanged, by design:** the personal Space on desktop, the missing sidebar header for this computer, the branch prefix as a preference of the person, and deleting a Space leaving the copies on other devices (`CHANGELOG.md`). These are product choices for the user, listed in the final report.
9. **Older devices.** A device that lacks a new relay command answers with a clear message to update it. No silent failure.

10. **The second copy goes.** The user named the duplicated local and remote logic as the main problem; the bugs are its symptoms. A stage is not accepted when it only patches the behavior and keeps both paths. The simplifications (`ST-S1` to `ST-S6`, `SC-S1`, `SC-S2`, `SC-S4`, `SE-B1`, `SE-B3`, `SE-B4`, `PA11`) are required, and the old path is deleted in the same stage.
11. **It does not grow back.** Stage 6 adds a check to the app's tests: `isLocal`, `primaryId`, `LOCAL_DAEMON_ID`, `parseEnrolledDaemonId` and `kind === 'local'` may appear only in a short list of files, each with its reason. A new branch elsewhere fails the test.

## Shared contracts

- `DaemonSession` holds `worktreeStart` and `autopilotProfiles` for every daemon, filled from the root snapshot and change events. `stores/daemonScope.ts` exports `daemonWorktreeStart(root, transport)` and `daemonAutopilotProfiles(root, transport)`. Writes go through `daemonCommand(root, transport, input)`.
- `root.syncProjectFolders(projectId)` resolves the owning daemon itself and publishes folders for any device.
- The root event feed says when a project gets, changes or loses its Space link: additive event data `{ type: 'project.spaceLink.changed', link: WorkerBackendLink | null }` with the project in `event.projectId`.
- Folder choice: `folderChooser(transport)` in `shell/folderChooser.ts` returns a function that asks for folders, with the system dialog here and the browse dialog elsewhere.
- Settings of a device: `openDeviceSettings(root, page, transport)` in `features/settings/openDeviceSettings.ts` selects the device and opens the page.
- Commands go through `daemonCommand` or `root.command` with a place, never through bare `transport.command`.

## Stages

The five first stages run in parallel in this checkout. Each owns its paths and commits only them. `packages/i18n/messages/desktop/*.json` is shared: small edits, reread before each edit.

### Stage 1 — Relay and daemon parity (`CLO-985`)

Owns `packages/protocol`, `apps/daemon`, `packages/app/src/daemon/httpTransport.ts`, `channelConfig.ts`, `config.ts`, `transport.ts` and their tests.

- [x] DR1 (relay side), DR2–DR8, SE-A3, decisions 1, 2 and 9, ST-S8.
- [x] Routes for power, archive retention and database over the relay, owner only.
- [x] The Space link event.
- [x] A test that every command type and every `HttpTransport` request is admitted or listed with a reason.
- [x] Security review of the widened policy.

Landed: `7c2919a69`, `da09b852b`, `bf0203f4a`, `5c5bc6cf7`, `f54a9336c`, `6d2352ff0`, `2d892fbf5`, `4df23b265` (security review), `78ee9f754`, `ddafcc189`. Complete.

### Stage 2 — One session per daemon (`CLO-986`)

Owns `packages/app/src/stores`, `packages/app/src/daemon/registry.ts`, `usePlaceTransport.ts`, `features/backends/spaceSync.ts`, `backendActions.ts`, `webBackends.ts` and their tests.

- [x] First, the contracts above, so other stages can use them.
- [x] ST-B1 to ST-B8, ST-B11, ST-B12, PA3 and the store part of ST-B4, ST-B9, ST-B10 and DR1.
- [x] ST-S1 to ST-S7: one lifecycle, one event handler, one lookup by transport, one activity source, one `addProject`.

Landed: `3d951f5fb`, `0c503a3bd`, `191523d0a`, `8ecafc641`, `25fa0b6e4`, `04c445e52`, `edd53cc84`, `7ad088647`, `a1243ccda`, `4c3365d9c`, `832cc0e9f`. Complete.

### Stage 3 — Sidebar and new chat (`CLO-987`)

Owns `packages/app/src/features/agents`, `features/chats`, `stream`, `shell/shellCommands.ts`, `shell/Shell.tsx` and their tests.

- [x] SC-B1 to SC-B11, SC-B13, SC-S1, SC-S2, SC-S4, SC-S5, and the composer part of ST-B4 and ST-B9.

Landed: `0e6ecbb3a`, `010c8fb13`, `ceff3ee66`, `b338bb9bc`, `7f76c254f`, `21d050989`, `0c9bf9e1b`, `bba5e2549`, `4ede626f0`, `e15af4219`. Complete.

### Stage 4 — Settings and device setup (`CLO-988`)

Owns `packages/app/src/features/settings`, `features/spaceFolders`, the rest of `features/backends`, `features/remote`, `shell/AddProjectForm.tsx`, `BrowseFolderDialog.tsx`, `CloneRepositoryForm.tsx`, `FolderList.tsx`, `UsageStatus.tsx`, `projectDialogs.tsx` and their tests.

- [x] SE-A1, A2, A4, A6, A7, A8 and SE-B1 to SE-B8, with `folderChooser` and `openDeviceSettings` first.

Landed: `e4a691fe9`, `b42876ab1`, `1fc5357cc`, `5b78a2c21`, `187236b40`, `61de0c4b6`, `b43595df1`, `630fc2e83`, `35c81cbf1`, `0ecd48d05`, `f4d8a71ad`, `e4f2d2b20`. Complete.

### Stage 5 — Panel and features (`CLO-989`)

Owns the other `packages/app/src/features` and their tests.

- [x] PA1, PA2, PA4 to PA7, PA11, PA12, SC-B8 (browser part), SC-B12.

Landed: `e0da46f76`, `25115664c`, `56ac82dca`, `619add0ca`, `29a91510e`, `95cbfbd18`, `acaa8803f`, `565ab904c`. Complete.

### Stage 6 — Always store the device ID (`CLO-990`)

**Depends on** stages 2, 3 and 5, since it touches their files.

- [x] SC-S3 and PA10: drafts and checkouts store the device ID; `null` means only "not chosen". Saved drafts migrate.
- [x] The check of decision 11: `packages/app/src/daemon/deviceBranches.test.ts`.
- [x] Settings, folder and worktree actions take the device they are shown for.

Landed: `92b8b6a7e`, `06a81f8ac`, `28d034b28`, `a61cdded7`, `a2d0696e0`, `ee2aef3ff`, `43d9cdfaf`.

Second pass after the independent review:

- [x] Stores: one start selection, one restore path, one catch-up policy for notifications, one Space link lookup, one builder of device choices.
- [x] Features: one rule for the default device and one for the device the window asks for; no silent fallback to this computer.
- [x] A failed Space no longer blocks the next one, and an older device asks to be updated.

Landed: `6b1f7aea1`, `eabd41e02`, `066fb859c`, `1b8a48fa4`, `464d8e09c`, `8adc17698`, `6cd8218f2`, `599aa2615`, `163406845`, `78500bbf9`, `b74ad642e`, `9515388b9`, `a8ffcafb4`, `726514899`. Complete.

### Stage 7 — Integrated check (`CLO-991`)

**Depends on** all others. Independent review, screenshots of the changed views, full test suite, typecheck and lint, pull request.

- [x] Independent reviews, and a second pass over the fixes of start and reconnect.
- [x] Screenshots of the changed views on fixtures.
- [x] Full suites, typecheck, lint and builds. Four browser tests of the daemon fail on `next` as well.
- [ ] Try it on a real second device and a real older version.

Landed: `6efe4b8a8`, `287ee5bee`, `c5d362a25`.
