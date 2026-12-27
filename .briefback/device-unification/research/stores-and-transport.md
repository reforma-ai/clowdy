# Stores and transport: local and remote device paths

Read at `4c7406f02`. Paths without a prefix are under `packages/app/src`. "Peer" means a daemon on another device (`EnrolledDaemonSession`), "primary" means the daemon on this computer. Everything here comes from reading code and following calls; nothing was run, so the scenarios are predictions. Confidence is stated for each finding.

## Summary

`DaemonSession` already owns the data of one daemon, but the lifecycle around it is still written twice in `RootStore`: load, follow, feed status, resync, retry and event handling. Most behavior bugs below are steps one copy has and the other lacks. Two causes explain nearly all of them:

1. Per-daemon facts are kept as fields of the window: `worktreeStart`, `autopilotProfiles`, `branchPrefix`, `bannerVisible`, `#states`, and the primary-only links in `backends.worker.links`.
2. Creating and maintaining a Space on this computer includes steps that look the project up through `backends.linkOf`, which knows only this computer's links.

## Behavior bugs

### B1. A new Space on another device throws the window back to the first Space

- **Where:** `stores/RootStore.ts:3926` (also `:3881`), then `:1203-1213` in `#applySharedSpaces`.
- **Local:** `addProject` selects the project's native ID, which is in `projects` and therefore in `navigationProjects`.
- **Another device:** it selects the peer's native project ID. That ID is never in `navigationProjects`, which holds `projects` plus shared Spaces under their `keyOf` key. The next shared read (a 15 s timer, or window focus) finds the selection missing. `materialized` is undefined because `selectedShared` compares `keyOf` with a native ID, so the selection is cleared and the first shown Space is opened.
- **Scenario:** add a Space on a Linux server, start typing, and within 15 seconds the window switches to another Space. The draft device was also stored under the native ID (`:3927`), so it is not found under the Space's real key.
- **Same path, unlinked folder:** when the folder is already a project on that device, `knownRemote` (`:3872-3883`) is selected without linking it to the cloud. The local branch links it (`:3940-3972`). An unlinked peer project is not in the sidebar, so the user is bounced out and cannot get back.
- **Fix:** after the peer resync, refresh the shared Spaces and select `uiProjectIdFor(...)` as resolved through the Space. `#resolveUiProjectForPending` (`:4578`) already does this mapping at startup. Link an unlinked known project as the local branch does.
- **Size and risk:** M. **Confidence:** high for the native ID and the reset condition, not reproduced.

### B2. A Space added on another device stays "not on this device" until reconnect

- **Where:** `stores/RootStore.ts:4681-4689`; `spaceLinks` is written only at `:4460` and `:4848`.
- **Local:** links come from `backends.worker.links`, which `backends.refresh()` rereads every 15 s.
- **Another device:** links come only from a full snapshot. `project.upserted` adds the project to `peer.projects` but carries no link, and nothing rereads the links. `projectBindings` (`:2815-2820`) needs the link.
- **Scenario:** Clowdy on the laptop is connected to a Mac mini. Create a Space on the Mac mini. The Space appears in the laptop's sidebar, but without the Mac mini's folders and chats, and the laptop offers to set it up there. It stays so until the device reconnects.
- **Second effect:** `ensureEnrolledSpace` resyncs only when folders were requested or the project is unknown (`:4231`). For a call without folders the project is already known from the event, so there is no resync and `ensureSpaceMachine` (`:3118`) returns `undefined`. `features/agents/Screen.tsx` then throws "couldn't prepare this machine", and a retry repeats it.
- **Fix:** have the daemon publish link changes, either as a `spaceLink` on `project.upserted` or as a small event. Keep links in `DaemonSession` for every daemon, the primary included. As a stopgap, reread the snapshot when an unlinked project arrives on a peer.
- **Size and risk:** M; the event is additive in the protocol. **Confidence:** high.

### B3. Folders of a Space on another device do not reach the Space's folder list in the cloud

- **Where:** `stores/RootStore.ts:4019` against `:3907-3929`; `:4034-4061`; `features/backends/spaceSync.ts:109-111`.
- **Local:** after `project.add`, and after every folder edit, `syncProjectFolders` publishes names and Git URLs. `watchLinks` repeats that in the background (`:3678-3691`).
- **Another device:** `addProject` never calls it. `features/settings/projects/projectActions.ts:149,160,241` do call it, but it uses `this.transport` and `backends.linkOf`, so for a peer project it returns without doing anything. No publishing code was found in the daemon worker.
- **Scenario:** create a Space with a repository on an SSH server. The Space has no folders in the cloud, so a second device has nothing to clone and the picker cannot prepare it. If the desktop app also runs on that device, its own reconciliation repairs the list. A headless server has none.
- **Fix:** resolve the project's binding (`workspaceBindingFor`), take the link and transport from its session, and run one sync for every daemon. `spaceFolderBindings` (`spaceSync.ts:66`) also returns an empty map unless the transport is local; pass the owning transport. Moving the sync into the daemon would be cleaner, but larger.
- **Size and risk:** M. It writes to the shared list, so gone folders and concurrent devices need care. **Confidence:** high that the code does nothing for peers; medium on every downstream symptom.

### B4. Autopilot shows and edits this computer's profiles while another device applies its own

- **Where:** `stores/RootStore.ts:4750-4751`, `:761-764`, `:738-758`, `:825-832`; used at `features/chats/Composer.tsx:492-512` and `:2098-2135`.
- **Local:** the daemon and the window share one set of profiles.
- **Another device:** `profilesForProject` layers the Space override over the primary's global profiles. The peer's snapshot carries its own `autopilotProfiles`, which is ignored, and so is its change event. On `chat.create` the daemon keeps only the level and rebuilds the options from its own profiles (`apps/daemon/src/domain/chats.ts:252-260`, `packages/protocol/src/domain.ts:360-382`).
- **Scenario:** restrict "Safe" globally on the laptop, then start a chat on a server. The composer shows the restricted options, but the run uses the server's options, which can allow more.
- **Web:** the window has no profiles, so it shows defaults. "Apply to all" writes to the unavailable primary transport first, fails with an error toast, and never reaches the Spaces.
- **Fix:** keep `autopilotProfiles` in `DaemonSession` and read them through the project's session. For "Apply to all", write to each connected daemon. `BACKEND_WORKSPACE_COMMAND_TYPES` (`packages/protocol/src/backendWorkspace.ts:97`) contains no `settings.*` command, so writes need an explicit relay policy. Reads need no protocol change.
- **Size and risk:** M. It affects permissions, so handle it early. **Confidence:** high.

### B5. The web version does not notice that a device's feed was lost

- **Where:** `stores/RootStore.ts:4653-4657`; compare `handleFeedStatus` at `:5222-5264`.
- **Local:** `reconnecting` sets `syncStatus`, shows the retry banner, starts a 30 s recovery clock (`FEED_RECOVERY_MS`), and `connected` retries failed agent reads.
- **Another device:** `#followPeer` ignores `reconnecting`. `DaemonSession.syncStatus` exists on peers but nothing writes it. There is no recovery clock.
- **Desktop:** partly covered, because the main process reports `offline` when the upstream is lost.
- **Web:** `features/backends/webBackends.ts:431-481` reports status only when a connection is opened. `notifyTunnelFailure` sees requests made through the bridge, not those of `HttpTransport`. `SyncBanner` follows only the primary, so it never appears.
- **Scenario:** in the browser, the device goes to sleep during a run. The chat keeps its last state with no sign that it is stale; the user finds out when a request fails.
- **Fix:** one feed-status handler per session that sets `session.syncStatus`, with the banner derived from the session of the active place. Feed loss beyond the banner delay should trigger a health probe that sets `offline`.
- **Size and risk:** M. **Confidence:** high that the status is dropped; medium on how long it stays unnoticed in production.

### B6. Notices from other devices are dropped

- **Where:** `stores/RootStore.ts:4742-4743`.
- **Local:** a toast. **Another device:** ignored, so the web version never shows a notice.
- **Scenario:** Claude reaches its usage limit on the server and its runs are paused (`apps/daemon/src/runs/driver.ts:2101`), or the daemon restarted and interrupted runs (`apps/daemon/src/runs/service.ts:1724`). The user sees chats stop without an explanation.
- **Origin:** `82235d8f8`, whose message does not mention it. No comment or test explains the gate.
- **Fix:** notify for every session and add the device name for a peer. Skip events replayed from before the snapshot.
- **Size and risk:** S. **Confidence:** high.

### B7. A failed first read leaves a device stuck on desktop

- **Where:** `stores/RootStore.ts:4476-4481`.
- **Resync:** retries after `RESYNC_RETRY_MS`, or marks the device offline (`:4864-4876`).
- **First open:** sets `phase = 'unreachable'` and stops. The registry entry stays `connected`.
- **Who retries:** web does, on every shared refresh (`:918`, `:972`). Both calls are gated by `!primarySession` or `cloudOnly`. Desktop retries only on `wake()` or a manual retry, and `#connectSpaceEnrolledPeers` skips the device because it is already in `enrolled` (`:3482`).
- **Scenario:** one timeout while the app starts, and the device looks connected but its chats are missing until the computer sleeps and wakes.
- **Fix:** use the resync path for the first open (see S1), and drop both `cloudOnly` gates. The retry already has a cooldown and checks the directory.
- **Size and risk:** S. **Confidence:** high.

### B8. Reopening a device skips part of what a resync refreshes

- **Where:** `stores/RootStore.ts:4440-4482` against `:4806-4863`.
- **Skipped when an existing session is reopened:** removing Spaces deleted meanwhile, `models.reloadOpened`, `github.changed()` and `gitlab.changed()`.
- **When it happens:** the outage cannot be resumed, and a retry opens the device before the status event starts a resync. The resync then joins the open (`:4782-4797`).
- **Scenario:** sign in to GitHub on the server while it is unreachable from the laptop. After reconnect the laptop can still show it signed out. A Space deleted there can keep its state.
- **Fix:** S1. **Size and risk:** S as a patch. **Confidence:** medium-high; it depends on which path wins.

### B9. The starting branch of a new worktree is this computer's setting

- **Where:** `stores/RootStore.ts:4748-4749`; `features/agents/DraftChat.tsx:578`; `features/settings/WorktreeStartRow.tsx:37`; `features/settings/BranchPrefixRow.tsx`.
- **Another device:** the chip computes the default base from the primary's `worktreeStart` (`features/agents/WorkspaceChips.tsx:296`), while the daemon has its own. The row is on the Source control page, which has a device selector (`SettingsDaemonScope.tsx:17`), but it always writes to `root.transport`.
- **Scenario:** select the server in Settings and change "Start from": this computer changes instead. In the web version saving always fails with a toast.
- **Fix:** store it per session, write through `useTargetTransport`, and allow the command through the relay. Decide whether the branch prefix belongs to the person or the device: chat creation sends the client's prefix, except when it is the default, so the device's own prefix wins in that case only.
- **Size and risk:** S-M. **Confidence:** high for `worktreeStart`; the branch prefix needs a product decision.

### B10. This computer is missing from the devices of a Space that is not set up here

- **Where:** `stores/RootStore.ts:2994-3009`, `:3032`, `:3109`; `features/tasks/commands.ts:112-144`.
- **Another device:** any online owned device is offered with `linked: false` and is provisioned on selection.
- **This computer:** listed only when already bound. Its own directory entry is skipped as `ownMachineId`, and `ensureSpaceMachine` cannot provision it.
- **Scenario:** "Start chat" on a task of such a Space. In the browser the MacBook is offered and prepared. On the MacBook itself the action says that setup is required, or picks another device.
- **Deliberate part:** desktop must not approve a new clone silently (`Screen.tsx`, comment at the auto-ensure target). That argues for asking about the folder, not for hiding the device.
- **Fix:** list this computer as `linked: false` and send its selection to the existing placement flow (`placeSpaceFolders`).
- **Size and risk:** M. **Confidence:** high on the lists; medium on the preferred UX.

### B11. Read marks made during a short outage are not sent on resume

- **Where:** `stores/RootStore.ts:5086-5098`; the flush lives only in `ActivityStore.ts:439`, inside snapshot ingestion.
- **Local:** a reconnect takes a fresh activity snapshot (`:5229`, `:5317`), which sends queued marks.
- **Another device:** `resumePeer` restores the old view and replays events without a snapshot, so the queue waits for a full resync or another read in the same Space.
- **Scenario:** open a finished chat while the server is briefly unreachable. On the phone or in the browser it stays unread.
- **Related difference:** after a gap, local completions are absorbed by the snapshot, while a peer's replayed events each go to `notifyActivity`. One reconnect can therefore produce several notifications for the server and none for this computer. Choose one rule.
- **Fix:** flush `#pendingReadUpdates` for the daemon in the shared "session is live again" step. **Size and risk:** S. **Confidence:** high.

### B12. Failed agent reads are not repeated for a peer after a feed reconnect

- **Where:** `stores/RootStore.ts:5237` against `:4654` and `:5096`.
- The peer retry runs only when a resume is pending. A socket reconnect without an `offline` status leaves the provider list as failed until `agents.changed`.
- **Fix:** the shared feed-status handler from B5. **Size and risk:** S. **Confidence:** high, low frequency.

## Pure simplification

### S1. One session lifecycle

Move load, follow, feed status, resync and retry into `DaemonSession`, with a small callback for what the window does with a snapshot. It replaces:

- `load` (`:3233`), `#resync` (`:5350`), `#follow` (`:5306`) and `#recoverFeed` for the primary;
- `openEnrolledDaemon`'s inner connect (`:4440`), `#runPeerResync` (`:4806`) and `#followPeer` (`:4645`) for peers;
- maps keyed by daemon that describe one session: `#peerResyncSeq`, `#peerResyncing`, `#peerResumeCursors`, `#peerResuming`, `#enrolledRetryAt`.

First open and resync become the same function. Opening the route (registry, approval, SSH or Cloud) stays outside, as does the resume rule for peers. This closes B7, B8 and B12 and gives B5 and B11 one place. **L, medium-high risk:** the join and supersede rules at `:4771-4804` exist for real reconnect races and have tests in `RootStore.reconnect.test.ts` and `registry.test.ts`. Do it in steps: snapshot application first, then feed status, then retry.

### S2. One event handler

`#handleSessionEvent` (`:4661-4769`) branches on `peer` about fifteen times. Ownership indexes can be kept for the primary as well: `resolveDaemonId` would then read one index instead of an index plus scans of `enrolled` and `#states` (`:1876-1959`). `project.deleted` should run one cleanup; today only `#dropProject` calls `ui.forgetProject` and moves the selection. The remaining real difference is that a new first project is selected automatically on the primary. **M.**

### S3. One activity source type

`ActivityStore.ts` keeps four `#primary*` sets and five fields next to `PeerActivitySource` (`:132-145`), and pairs of methods: `applySnapshot`/`applyPeerSnapshot`, `applyEvent`/`applyPeerEvent`. Both already call the same private functions. Store the primary as another source under its daemon ID. The `daemonId === primaryId ? undefined : daemonId` conversions in `RootStore` (`:1522`, `:1653`, `:2290`) then disappear. `chatCompletionsForDaemon` (`:176`) also falls back to the primary's capability for an unknown peer; it should answer `false`. **M, low risk.**

### S4. One lookup by transport

`streamsFor`, `modelsFor`, `githubFor`, `gitlabFor`, `agentsFor`, `projectsFor`, `refreshAgentsFor` and `commandFor` (`:2055-2188`) each check primary, then peer, then make a temporary store in one of four maps. `stores/daemonScope.ts` wraps them again with a `kind === 'local'` branch, although `root.command` and `commandFor` meet in `#commandOn`. Use `daemons.sessionForTransport(transport)` with one unavailable result.

Two of these fall back silently: `projectsFor` (`:2153`) and `refreshAgentsFor` (`:2147`) return or refresh the primary when a peer has no session. `daemonProjects` in Skills and MCP settings can thus list this computer's Spaces for another device. The Settings scope waits for the session first, so no reachable case was found. Fail closed anyway. **M, low risk.**

### S5. One map of project states

`#states` holds both primary projects and `backendOnly` Space shells, and `#enrolledUiStates` (`:1370`) repeats peer states selected by native ID. After B1, no peer project needs to be selected by native ID, so `#enrolledUiStates` and its lookups can go, including the special case in `#uiOrderTargets` (`:2348-2372`). Keep Space shells in their own map. **M-L, after B1.**

### S6. One `addProject`

`:3853-4022` is two versions of the same sequence: find a known project, prepare a cloud Space, send `project.add`, discard an unused Space, refresh, select. Parameterize by session. Pairing this computer (`prepareRemoteSpace`) stays a primary step. The team choice should be the same: local picks "Personal" or the first team, remote refuses when there are several (`backendActions.ts:412` against `:432`). Fixes the source of B1 and B3. **M.**

### S7. Loading states gated by `cloudOnly`

`isSpaceDevicesLoading` (`:1769`) always answers `false` on desktop, although a desktop Space can also live only on another device. `Screen.tsx:809` adds its own checks, so no clear failure was found. `secondaryDataReady` (`:1841`) uses `isLocal` to skip waiting for the open chat; `openChatSettled` alone would cover both. Maintenance only as far as traced. **S, low-medium risk:** the second was added to avoid competing requests on slow links.

### S8. Two names for one transport kind

`root.ts:218` builds the web transport without `enrolled: true`, while `registry.ts:83` sets it. `#requireSpaceFolderSetup` (`httpTransport.ts:1639`) therefore tests three conditions that together accept every current kind. Remove the flag and the check, or make it a capability in `channelConfig.ts`. Also use the `localFilesystem` capability in `projectBindings` (`:2806`), as `#isLocalDaemon` does. **S.**

## Legitimate branches

- `registry.ts:112` — a non-local daemon that is not connected gets an unavailable transport; fails closed.
- `RootStore.ts:1950-1957` — unresolved targets become `UNRESOLVED_DAEMON_ID`. The primary fallback remains only before the first load.
- `RootStore.ts:3804-3807` — a command that names no place goes to this computer; deliberate, from `469182e2f`.
- `RootStore.ts:3268-3280` — a remembered remote selection waits instead of opening a local Space.
- `RootStore.ts:2461-2463` and `UiStore.reconcileRemoteReadState` — only the local client migrates old browser storage; both are commented.
- `NewChatDrafts.ts:755` and `RootStore.ts:4724` — the primary's drafts have no daemon stamp; a storage format, covered by the earlier audit.
- `RootStore.ts:5106-5180`, pause, resume and the 30 s expiry — offline handling for a route that can disappear. The primary has no equivalent state.
- `RootStore.ts:5003-5034` — "pause remote devices" applies to remote devices by definition.
- `RootStore.ts:3638` `watchPersonalSpace` and pairing — register this computer with the account.
- `RootStore.ts:5290` branch-prefix delivery and `memory.connect` — the primary receives this person's settings. A peer without a personal notes home uses its Space's backend (`apps/daemon/src/backend/worker/memory.ts:64`). Worth a product decision, not a defect.
- `RootStore.ts:4752-4757` — copies a peer's task update to an open Space board; the primary's board receives it through its own state.
- `RootStore.ts:3240-3260` — one-time imports of old local preferences.
- `httpTransport.ts` `#requireLocalClientTrust` — client approval must happen on the physical device.
- `browserSettings` with `forcedDisabled` on web — the built-in browser belongs to the desktop shell.
- `channelConfig.ts` protocol header and authenticated health — transport details, in the right place.

## Suggested order

1. B6, B7, B11: small and independent.
2. B1 with S6, then B3.
3. B4 and B9: move daemon settings into `DaemonSession`; settle the relay policy for writes.
4. B2: links in the feed.
5. S1 with B5, B8 and B12, then S2 to S5.
6. B10 after a decision on the desktop flow.

## Not checked

- No test or app was run, including for B1, the easiest to reproduce.
- UI outside these stores was read only where a finding led there.
- `UiStore.ts` and `NewChatDrafts.ts` were searched for local and remote branches, not read in full.
- Whether other relay settings commands are admitted by a different route was not traced.
