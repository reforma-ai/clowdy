# Enrolled-machine workspace parity

> Update each stage after verification, independent review and commit. Record actual checks and remaining gaps.

**Goal:** Choose an execution machine when creating a chat. The chat and its worktree live on that machine; selecting the chat automatically routes the existing side panels to its workspace, without requiring SSH or switching the whole window.

**Approach:** Reuse the existing daemon workspace services and authenticated enrolled transport. The chat/worktree determines the machine and the relevant workspace context. Local and remote chats can be selected in the same window. Keep backend-scoped shared chats distinct from full machine access. The previous whole-window activation is a transport proof, not the primary user flow.

**Tasks:** `CLO-757`

## Decisions

- Machines are private to their enrolling account by default. An active owner can use their own machine. Sharing full workspace access is explicit for each authorized member; existing scoped team sharing never upgrades automatically. A member grant is separate from Space access and requires owner confirmation. Removing the encompassing share, membership, account or enrollment invalidates the full grant; restoring scoped access does not restore the full grant.
- The confirmation explains that interactive work runs as the machine's OS account and may expose its files and credentials. Use a dedicated trusted environment for shared machines. There is no isolated OS account per member; application-specific owner-only controls are not OS isolation.
- Preserve the existing scoped backend chat and permission model; full-workspace sessions have a recorded backend actor and cannot borrow the enrolling account's backend authentication. Keep backend membership and administrative APIs separate from workspace access. Do not imply private machine-local data is protected from an explicitly trusted collaborator.
- Reuse the desktop's existing workspace views and transport rather than recreating file, terminal and Git screens. The workspace connection is bound to the chat's machine and authenticated account; side panels bind to the chat's actual worktree. Switching chats changes panel context without changing the window or another chat. Retain managed SSH and local behavior. Never silently fall back to another machine.
- Include remote development commands and managed previews in the completed feature; implement and review those separately from the workspace connection. Browser/device-local operations still run on their actual device; no claim of cross-platform OS-native parity where unavailable.
- Do not create a general network forwarding service, expose a daemon listener publicly, share credentials with the renderer, or relax existing backend authorization. Bound resource use and close revoked workspace sessions promptly. No production deployment or restart of the running app.

**Reuse:** `apps/desktop/src/renderer/daemon/transport.ts`, `apps/desktop/src/main/remote/`, `apps/daemon/src/http/`, `packages/protocol/src/api.ts`, `apps/daemon/src/backend/machines.ts`, `apps/daemon/src/backend/worker/`, and the existing backend access and audit services.

**Research:** `research/index.md`, `research/transport-and-data-ownership.md`, `research/backend-machine-permissions.md`, `research/surface-parity-matrix.md`, `research/trust-model-and-contract.md`. This plan supersedes the suggested open decisions in those research notes.

## Stage 1 — Grant model

**Depends on:** None.
**Tasks:** `CLO-758`

- [x] Complete
  - [x] Model active owner access and explicit per-member grants, with stable identities and migration preserving existing scoped access
  - [x] Owner-only authorization, audit and grant lifecycle; no escalation via scoped sharing
  - [x] Test revocation, persistence, unavailable members, re-grant and existing scoped chat behavior

**Read:** `apps/daemon/src/backend/README.md`, `apps/daemon/src/backend/access.ts`, `apps/daemon/src/backend/machineSchema.ts`, `apps/daemon/src/backend/store.ts`, `apps/daemon/src/backend/machines.ts`, `packages/protocol/src/backend.ts`.

**Files:** machine schema/store migration and authorization in `apps/daemon/src/backend/`; member-facing contract in `packages/protocol/src/backend.ts`; focused existing/new machine and access tests in `apps/daemon/test/`. No workspace transport yet.

**Done when:** prior scoped shares grant no new authority; owner and explicitly granted active members are correctly distinguished, and access removal does not silently restore full grants.
**Verify:** focused backend machine/access/auth and schema migration suites, daemon and protocol typecheck, scoped lint.
**Commits:** `3927a1bcf` — explicit workspace grants; independent review found no in-scope defect. Workspace and migration tests passed; protocol typecheck and scoped lint passed. Known pre-existing invitation fixture and daemon typecheck failures remain. No live workspace transport yet.

## Stage 2 — Workspace connection

**Depends on:** Stage 1.
**Tasks:** `CLO-759`

- [x] Complete
  - [x] Authenticated workspace connection for authorized enrolled machines using current daemon services
  - [x] Worker-side policy, actor identity, lifecycle, streaming and resource bounds
  - [x] Revocation, offline, reconnect and cross-account/machine separation; no arbitrary destination access

**Read:** `research/transport-and-data-ownership.md`, `research/trust-model-and-contract.md`, `packages/protocol/src/api.ts`, `apps/daemon/src/http/server.ts`, `apps/daemon/src/backend/server.ts`, `apps/daemon/src/backend/worker/worker.ts`, `apps/desktop/src/main/backends/service.ts`, `apps/desktop/src/main/remote/connection.ts`.

**Files:** protocol and separately organized backend/worker workspace connection feature, existing daemon service integration; Electron main connection adapter under `apps/desktop/src/main/remote/` and `apps/desktop/src/main/backends/`. Tests alongside each owner.

**Done when:** disposable enrolled daemon requests and live streams operate under the selected authorized session, are closed on revocation and recover safely from disconnect; unauthorized users cannot open the workspace.
**Verify:** focused daemon/backend transport and desktop connection suites, typecheck and scoped lint; real disposable worker round trip.
**Commits:** `1efebb793` — read-only health/snapshot pilot with transactional session invalidation; independent review and parent integration: 53 focused daemon and migration tests, 25 protocol tests, protocol typecheck and lint passed. Existing unrelated daemon typecheck errors remain. Packaged acceptance remains outstanding.

- `18fae4378` — live event streams, versioned file reads/writes, listing and watch with bounded streaming. Independent review fixed six defects; final workspace suite 14 pass, broader focused backend 61 pass before the final test, protocol 50 pass; typecheck (protocol) and lint pass. Remaining: wider workspace operations, terminal streams, desktop integration.
- `45763c2a2` — main-owned authenticated workspace adapter; independent review verified 80 desktop tests, desktop typecheck and lint. Not yet composed with the live BackendService or activated in the UI.
- `1d07eb8b8` — BackendService composition and account/credential lifecycle; independent review fixed bounded cleanup and malformed selection handling, 80 focused desktop tests, typecheck and lint passed. Not yet integrated with the window/renderer.
- `ab051d6a5` — remaining file operations, workspace/Git reads and compatible desktop JSON/deadline handling; 71 focused daemon, 139 protocol and 86 desktop tests passed, protocol/desktop typecheck and lint passed. Known baseline daemon failures remain. Terminal streams, typed workspace mutations and UI integration are outstanding.
- `59decc72d` — local-backend workspace resolution and trusted status callback, with refresh/identity lifecycle; 94 focused desktop tests, desktop typecheck and lint passed. Live enrollment acceptance and remote selection still outstanding.
- `5de08170b` — backend/worker native terminal management and stream; independent review found no in-scope defect. 27 focused daemon and 140 protocol tests passed, protocol typecheck and lint passed. Desktop terminal adapter and sustained terminal/congestion acceptance remain.
- `2892ab5a5` — desktop main native terminal attachment, independently reviewed; parent reran 41 desktop terminal/adapter/service tests, desktop typecheck and lint passed. Actual combined adapter/worker acceptance: `7220f3226`, 2 tests / 67 assertions passed using real adapter under Bun against disposable backend/worker, owner and granted member; no Electron or packaged platform check.

- `dcc99c52d` — typed native project/worktree/chat/task actions and ordinary scripted turn/queue/edit/fork; independent review, 106 focused daemon tests and 151 protocol tests passed; parent reran 7 actions tests after routed-context scope correction. Daemon typecheck retains 18 baseline errors. Core authenticated transport verified; full surface parity proceeds in Stage 4.

## Stage 3 — Workspace UI and sharing

**Product correction (2026-12-11):** The user clarified that machine selection happens when creating a chat, and all side panels follow the selected chat and its remote worktree. No manual whole-machine selection is required. The earlier whole-window proof remains evidence for the transport; the stage is incomplete until the chat-scoped routing contract and implementation are verified. Research: `chat-scoped-routing-research.md` (complete).

**Architecture correction (2026-12-11):** The user confirmed that Git, Files, Docs and Terminal should use the same workspace services regardless of machine. Stop expanding separate routed panels and per-feature adapters. Resolve an authorized canonical chat workspace once, give existing panels the selected native-shaped transport, and centralize machine/session and place authorization at the connection and daemon boundaries. Preserve the existing backend actor checks for shared chats, credentials and administration, and the finite destination policy for managed previews. The existing tested routes remain compatibility infrastructure while the shared transport replaces duplicated caller wiring. Final Electron verification is deferred at the user's request. Reuse existing checks and group subsequent reviews; run only affected checks after fixes.

**Preview decision (2026-12-11):** Match local behavior: a configured loopback development endpoint on the authorized selected machine may be opened when an external process already owns the port. No process-ownership proof is required. Resolve the endpoint from the chat's canonical worktree configuration, pin it for the preview connection and retain the full-trust/session authorization and destination limits. See `chat-scoped-managed-preview-contract.md` for the updated decision and lifecycle constraints.

**Depends on:** Stage 1 for the machine sharing controls (the grant contract is complete); Stage 2 for connection selection and activation. The grant UI is independently implementable while the transport is being finished.
**Tasks:** `CLO-760`

- [ ] Complete
  - [x] Explicit grant and revoke controls in Settings > Machines; plain sharing warning
  - [ ] Select machine when creating a chat, provision its worktree on that machine, select any local or remote chat in the same window, and bind all side panels to the correct workspace
  - [ ] Preserve chat/machine/account identity in navigation, show remote workspace offline and removed access without fallback
  - [ ] Existing local and SSH paths unchanged

**Read:** `apps/desktop/src/renderer/features/backends/MachinesPage.tsx`, `apps/desktop/src/renderer/features/backends/MachineRow.tsx`, `apps/desktop/src/renderer/features/remote/`, `apps/desktop/src/renderer/root.ts`, `apps/desktop/src/main/remote/service.ts`.

**Files:** existing backends and remote features, their bridge contracts and main IPC as needed; use shared design components and existing views; tests and fixtures.

**Done when:** a signed-in owner or explicitly trusted member selects a machine for a chat and the resulting workspace tools follow that chat and worktree when selected, including local/remote and remote/remote switches. Scoped members retain only their authorized chat functionality. Offline and revoked access never fall back to another workspace.
**Verify:** focused desktop backends/remote/transport and UI suites, disposable visual check, typecheck and scoped lint.
**Commits:** `88b0fbaf6` — explicit per-member grant/revoke UI and confirmation; independent review, 55 focused tests, desktop typecheck and scoped lint passed. Visual check and workspace activation remain outstanding.
- `ccf0eedbd` — renderer enrolled HTTP/SSE transport, independent review fixed stale feed/watch deliveries; 179 focused tests, desktop typecheck and lint passed. Requires trusted mode and same-machine-only address wiring.
- `d27404d4d` — main enrolled environment lifecycle/persistence, independent review fixed six lifecycle defects. 341 focused remote tests, desktop typecheck and lint passed. Canonical backend/IPC composition still in progress.
- `0401b3160` — renderer enrolled machine status/guard/recovery UI; independent review plus parent banner regression, 205 scoped tests, desktop typecheck and lint passed. Connect action and trusted mode/identity checks underway.


### Chat-scoped delivery sequence

The existing backend chat creation already pins a chat to a machine and provisions its worktree. Window-level enrollment is only a transport proof. The normal flow must not reload or change the window daemon when selecting a chat.

- [x] Resolve a readable routed chat's canonical worker place through an authorized full-machine session. Bind backend/account/Space/chat/machine identity to the actual project, folder and worktree; do not trust client-local IDs. Pending, offline and revoked cases remain explicit.
- [x] Main-owned independent workspace adapters for different chat contexts under the same backend connection, with connection-wide invalidation and isolated cleanup.
- [ ] Bind a renderer transport and scoped panel state to the selected chat's canonical place. Keep local transport active for local chats and backend actor-aware operations for routed chat messages/tasks.
- [ ] Use the existing new-chat machine and worktree controls, and show local and routed chats together. A machine remains fixed to its chat.
- [ ] Route Files, Docs, Terminal, Git and managed previews to the selected worktree. Preserve native confirmations, stale-response isolation, offline transcript readability and explicit unavailable state for panels.
- [ ] Handle unlinked project provisioning according to the user's link decision, and remove the need for whole-window enrollment activation in the normal flow.
- [ ] Verify local → remote A → remote B → local in one real Electron window, including a write on each distinct fixture, terminal and Git place, reload, offline/reconnect and grant removal.

**Pending product decisions:** unlinked project linking UX, and whether scoped chat participants without a full-machine grant receive limited workspace access. The full-trust binding and independent main registry can proceed without changing either policy.

## Stage 4 — Workspace surface parity

**Depends on:** Stage 2 for independent backend capability expansion; Stage 3 for final UI and integrated acceptance. See `stage4-gap-map.md` for the updated surface inventory.
**Tasks:** `CLO-761`

- [ ] Complete
  - [ ] Files, documents, search, file watch, uploads/downloads, terminal streams, Git and worktrees work through existing UI
  - [ ] Agents/providers/models, chats, tasks, attachments, settings and navigation use the correct machine and identity
  - [ ] Remote commands and daemon-managed development previews work with explicit authorization and correct browser machine context
  - [ ] Review all native-only exceptions and make their device context clear

**Read:** `research/surface-parity-matrix.md`, `apps/desktop/src/renderer/daemon/transport.ts`, `apps/desktop/src/renderer/features/remote/`, `apps/desktop/src/renderer/features/servers/`, `apps/desktop/src/renderer/features/browser/`, `apps/daemon/src/http/servers.ts`.

**Files:** owning surfaces and existing daemon/transport features as identified by the parity matrix; no parallel UI. Preview support must stay within managed server scope.

**Done when:** each workspace feature is observed working locally and on the enrolled disposable machine, with documented genuinely device-specific limits.
**Verify:** scoped surface and transport suites, real disposable local/remote flow including browser preview; no unsupported surface reported as passed.
**Commits:** None yet.

## Stage 5 — Integrated acceptance

**Depends on:** Stage 4.
**Tasks:** `CLO-762`

- [ ] Complete
  - [ ] Independent defensive review, fix in-scope issues and repeat changed checks
  - [ ] Exercise local and remote owner, explicitly trusted member and scoped member; account and machine isolation, revoke during use, worker restart, reconnect and no fallback
  - [ ] Update README and CHANGELOG accurately; report platform and packaging gaps

**Read:** previous stage evidence, `research/surface-parity-matrix.md`, `README.md`, `CHANGELOG.md`, `apps/daemon/server/README.md`.

**Files:** feature defects only, acceptance evidence, docs and changelog.

**Done when:** the integrated revision meets the acceptance matrix and the review; no unverified feature is claimed. Record tested revision, environment, command results and gaps.
**Verify:** scoped integration gates and disposable acceptance, packaged Linux worker where feasible; full suite only with user authorization per AGENTS.md.
**Commits:** None yet.
