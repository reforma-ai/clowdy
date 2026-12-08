# Distributed Clowdy architecture

> Keep this plan current during implementation. Check a stage only after its acceptance criteria, verification, review and commit. Record changes and landed commits under the stage.

**Goal:** Make Spaces independent of execution machines, while allowing each Space to use a local or self-hosted collaboration backend.

**Approach:** Extract the collaboration service from the existing Bun daemon using separate stores and versioned contracts. Retain the ACP execution engine and machine-local resources. Desktop talks to the backend and uses routed worker operations; local deployment uses the same contracts as remote.

**Tasks:** `CLO-177`

## Decisions

- Backend owns logical Spaces, users, memberships, tasks, shared settings, chat metadata and authorized durable transcripts; execution daemon owns processes, ACP sessions, queues, file paths, provider credentials and worktrees.
- Backend is selected per Space. A desktop and a worker can connect to multiple backends simultaneously. Each backend namespaces identity/data. Changing backend leaves data on the old backend; no transfer now.
- Backend and worker can run independently or be installed together on any supported OS. Local desktop automatically starts both; no login or Internet required. Self-hosted backend is the initial remote option; future cloud is another deployment.
- Model users, teams and membership from day one. Persist real user, team and membership records with stable IDs, names and roles. Bootstrap one user without registration; allow a backend administrator to create additional users and teams and manage membership through a local administrative CLI, without requiring public signup or a login UI. Do not ship universal passwords or bypasses; use generated local credentials and explicit scoped pairing.
- Machines are personal by default, or shared with a team and optionally restricted. Backend checks both chat permissions and execution permissions. Shared chats can be continued by allowed colleagues on the same machine; private history and user credentials stay private.
- Worker initiates backend connection; backend routes authorized operations. Direct local transport is an optimization of the same contract, not a separate authority.
- Backend stores permitted transcript independently of machine availability. Worker retains native session and recovery data. Reading history does not imply the right or ability to resume on another machine.
- Spaces have logical Git repository/folder identities; clone automatically on the selected machine if not linked, reuse existing explicitly mapped roots, create worktrees automatically, and use Git commits to transfer changes. Non-Git folders require explicit machine mapping.
- Separate device preferences, member preferences, team policy, Space overrides and machine configuration. No generic sync of all settings.
- Team GitHub App is optional and scoped to allowed repositories; native personal GitHub account remains selectable in Changes. No automatic credential fallback or sharing personal credentials.
- Keep Bun/TypeScript unless verified constraints justify a change; independent process roles rather than an immediate language rewrite.

**Reuse:** existing task APIs and ACP engine, worktree provisioning, native Git and optional GitHub App transport, existing remote and direct transport, stream reconstruction. See [research index](research/index.md).

## Contract baseline

Canonical identifiers are scoped by backend ID; logical Space, user, team and machine IDs are opaque. Execution references additionally carry machine and chat/run ID. API requests carry authenticated actor and Space context; worker enrollment and grants are explicit. Backend owns durable command intent and acknowledgment; worker owns accepted execution, idempotent receipt and event outbox. Backend publishes ordered transcript revisions and task changes; client cursors are scoped to their backend. Worker-private session IDs and paths are not portable. Use explicit unavailable/offline states; never imply remote execution succeeded before acknowledgment.

## Out of scope

- Migrating or maintaining compatibility with the current database; transferring data between backends.
- Public cloud deployment, production account signup/login, billing, organization administration, complete mobile/web products.
- Moving active native provider sessions between machines, syncing uncommitted files, automatic load-balanced machine pools.
- Unrestricted cross-team access or personal credential sharing.

## Stage 1 — Separate collaboration authority from execution

**Depends on:** None.
**Tasks:** `CLO-641`

**This stage:** Extract a Bun/TypeScript backend role with its own SQLite store, lifecycle and versioned wire contract. Define backend-scoped user, team, membership, Space, logical folder, machine and execution IDs. Persist users, teams and memberships as first-class backend entities. Bootstrap a default user and personal team automatically, and provide an authenticated local administrative CLI to create/list users and teams and manage memberships. Issue distinct credentials for each provisioned user; use generated credentials and explicit pairing for non-loopback peers. Do not implement public signup, password recovery, or a login UI. Separate client and worker identities and enforce ownership at the service boundary, not just in UI.

- [x] Complete
  - [x] A fresh backend automatically creates one real user and personal team with stable persisted IDs
  - [x] An administrator can provision at least two distinct users, create a team and add/remove members; each user has independent identity and access
  - [x] Provisioned users can be listed for task assignment and membership changes revoke access
  - [x] A local backend starts without sign-in and survives client exit
  - [x] Two backend instances have independent identities and data; deny cross-Space and cross-team access
  - [x] Backend and worker launch independently with no provider dependency in backend

**Read**

- `apps/daemon/src/http/guard.ts` — relevant existing boundary and constraints.
- `research/topology.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/daemon.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/store.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/migrations.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/domain.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/api.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** A backend bootstraps a real default user, supports provisioning two independent users and team memberships through the administrative CLI, and validates member access; a local backend starts without sign-in and survives client exit; Two backend instances have independent identities and data; deny cross-Space and cross-team access; Backend and worker launch independently with no provider dependency in backend.
**Verify:** Contract and SQLite integration tests (bun test in apps/daemon); independent process startup and isolation fixture.
**Commits:** `b738e7121` — independent backend and identity store; checked: 5 focused tests / 27 assertions passed, daemon typecheck, backend/admin build and scoped Biome passed in stage worker. Remote worker pairing and startup smoke remain Stage 3/9; desktop integration Stage 7. Independent review fixed bootstrap and request-boundary issues.

## Stage 2 — Centralize Spaces, tasks and agent task tools

**Depends on:** Stage 1
**Tasks:** `CLO-642`

**This stage:** Move canonical task numbering, graph, statuses, labels, comments, references, assignment and claims into the backend. Keep logical folders and task links portable, including machine-qualified execution locations. Route UI and agent CLI/MCP through the same scoped service; claim and dispatch with a durable intent and explicit failure state, not cross-database transactions.

- [ ] Complete
  - [ ] Two clients see the same task board; distinct Spaces remain isolated
  - [ ] Agent task tools and UI read/write the same rows; task assign/claim is atomic under contention
  - [ ] Task assignees are user IDs; a member can select another eligible team member as assignee; active-run and location references contain backend/machine identity

**Read**

- `apps/daemon/src/commands/project.ts` — relevant existing boundary and constraints.
- `research/ownership.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/commands/task.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/runs/task-tools.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/domain/tasks.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/domain/taskLocations.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/tasks.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/domain/snapshots.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Two clients see the same task board; distinct Spaces remain isolated; Agent task tools and UI read/write the same rows; task assign/claim is atomic under contention; Task assignees are user IDs; active-run and location references contain backend/machine identity.
**Verify:** Focused task API, task-tool and concurrent-claim tests; two independent clients and agent CLI fixture.
**Changes:** Backend `BackendTasks` (`apps/daemon/src/backend/tasks.ts`, `taskSchema.ts`) owns numbering, statuses, graph, labels, comments, logical-folder references, member assignees, compare-and-set updates, durable claims (one live claim by partial unique index) and machine-qualified locations; routes in `BackendTaskRoutes`. Administrator-issued machine credentials and Space grants stand in for Stage 3 pairing. Daemon: `CLOWDY_BACKEND_LINKS` links a project to a backend Space; its agent task tools (`runs/backend-task-tools.ts`, same names for CLI/MCP) call the backend; local `task.*` commands are refused for it. Parity slice (uncommitted, parent commits): backend archive/restore batches with an archive page, delete, comment edit/delete, label routes, location update and the chat task list, with agent tools `task_link`, `task_archive`, `task_unarchive`, `task_location_update`, `task_list --mine/--archived`; schema version 6. Linear sync is unavailable for linked Spaces (no daemon sync code exists). Desktop board and commands on backend routes remain Stage 7 (contract in `apps/daemon/src/backend/README.md`).
**Commits:** `a27f8e681` — task authority, agent bridge and claims; parent reran 13 tests / 83 assertions exit 0. `efd1e783d` — added task archive/restore/delete, comments, labels and CLI parity; 29 tests/283 assertions passed. Desktop linked-space board integrated at `a0c49003c`; backend-only board is limited; Linear explicitly unavailable. Review.

## Stage 3 — Register and connect execution machines

**Depends on:** Stage 1
**Tasks:** `CLO-643`

**This stage:** Give a daemon a persistent machine identity, multiple backend memberships, capability inventory and online status. Use authenticated worker-initiated connections to a backend (including direct local optimization); route request and response envelopes by backend, machine and execution ID. Make personal machines private by default; team machines explicitly shared and restricted through grants. Protect credentials and use authenticated transport outside loopback.

- [x] Complete
  - [x] Linux, Mac and Windows are first-class machine types
  - [x] One machine connects to two backends and unrelated users cannot enumerate or use its private resources
  - [x] Reconnect does not duplicate accepted requests or lose acknowledged status

**Read**

- `apps/daemon/src/config.ts` — relevant existing boundary and constraints.
- `research/topology.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/http/server.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/http/routes.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/instance.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/main/remote/directConnection.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/main/remote/service.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/events.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Linux, Mac and Windows are first-class machine types; One machine connects to two backends and unrelated users cannot enumerate or use its private resources; Reconnect does not duplicate accepted requests or lose acknowledged status.
**Verify:** Transport contract and reconnect tests; two worker processes, access-denial and restart fixtures.
**Changes:** One-time pairing codes (`POST /v1/pairings`, `POST /v1/pair`) bind a worker's persistent `machineKey` to an owner per backend; worker store `backend-worker.sqlite` holds memberships, project links, receipts and outbox (replaces `CLOWDY_BACKEND_LINKS` and admin-issued machine credentials). Personal machines are invisible (404) to others; owner shares with a team, optionally restricted, and grants Spaces. Worker dials `GET /v1/worker/connect` (WebSocket, hello/welcome, online/lastSeen/capabilities); durable idempotent requests limited to `BACKEND_MACHINE_OPS` (only `machine.ping` now), access rechecked before delivery, receipts prevent re-execution, interrupted requests fail. Non-loopback needs TLS (pinned CA supported). Contract: `apps/daemon/src/backend/README.md` → Machines. Independent review fixed 5 defects (expiry of delivered requests, old socket after re-pair, result lost on connection rotation, CA change not reconnecting, results visible after access loss). Gaps: desktop UI (Stage 7), task/chat ops (4/5), result push, certificate issuance, pairing rate limit, keychain storage.
**Commits:** `250a86770` — 23 tests / 184 assertions passed (backend, backend-tasks, backend-machines incl. real two-backend/two-worker processes and TLS), Biome clean; daemon typecheck clean for this stage (one error in another agent's untracked `src/workspace-provisioning/`).

## Stage 4 — Prepare Space folders and worktrees on the chosen machine

**Depends on:** Stage 2, Stage 3
**Tasks:** `CLO-644`

**This stage:** Keep portable folder definitions in the backend and physical mappings in each worker. Reuse explicitly linked local clones; otherwise clone Git folders into a managed directory and create worktrees using the existing rules. Resolve all Space repositories automatically, never overwrite an existing checkout, and mark ordinary folders unavailable until explicitly mapped. Git commits, not filesystem synchronization, transfer code.

- [x] Complete
  - [x] First chat on server automatically clones all Git folders and prepares selected mode
  - [x] Second chat reuses the managed clone; explicitly linked paths are reused
  - [x] Non-Git folder, denied clone, dirty checkout and concurrent provisioning are reported safely

**Read**

- `apps/daemon/src/db/projects.ts` — relevant existing boundary and constraints.
- `research/ownership.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/commands/project.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/commands/workspace.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/workspaces.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/git/clone.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/git/worktreeBase.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/domain.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** First chat on server automatically clones all Git folders and prepares selected mode; Second chat reuses the managed clone; explicitly linked paths are reused; Non-Git folder, denied clone, dirty checkout and concurrent provisioning are reported safely.
**Verify:** Temporary local bare repositories and multiple isolated worker roots; provisioning and worktree regression tests.
**Commits:** `b8bfb23c0` — worker-local provisioning service; parent checked 9 tests / 25 assertions exit 0. Stage 5 integrated actual folder definitions and chat provisioning; completed. Team clone/worktree covered by Stage 8.

## Stage 5 — Centralize chat history and route execution

**Depends on:** Stage 2, Stage 3, Stage 4
**Tasks:** `CLO-645`

**This stage:** Backend owns chat metadata, durable renderable transcript, task links and attachment references, with permission checks. Worker owns provider session, queue, ACP, workspace and recovery. Pin chats to one machine and execution context; use idempotent command IDs, durable worker outbox and replayable per-chat sequence. Serialize collaborative sends and record the acting user. A disconnect preserves existing work and readable history; global claims wait, unaccepted sends fail or show pending, never replay an ambiguous run automatically.

- [ ] Complete
  - [ ] Client can read permitted history while execution machine is offline
  - [ ] Two allowed users can continue the same team chat on its original machine without duplicate turns
  - [ ] A private chat stays private; sharing history does not grant file/terminal/credential access
  - [ ] Restart and network loss preserve ordering, recover the acknowledged transcript and avoid duplicate ACP execution

**Read**

- `apps/daemon/src/domain/snapshots.ts` — relevant existing boundary and constraints.
- `research/ownership.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/commands/chat.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/runs/driver.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/runs/queue.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/chats.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/items.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/runs.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/db/attachments.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/workflows` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Client can read permitted history while execution machine is offline; Two allowed users can continue the same team chat on its original machine without duplicate turns; A private chat stays private; sharing history does not grant file/terminal/credential access; Restart and network loss preserve ordering, recover the acknowledged transcript and avoid duplicate ACP execution.
**Verify:** Run/queue and stream tests; two-client fake-provider end-to-end disconnect/restart simulation; live ACP smoke.
**Changes:** Backend `BackendChats` (`apps/daemon/src/backend/chats.ts`, `chatSchema.ts`) owns portable Space folders, chats pinned to one machine (`private`/`team`), routed create/send/cancel commands with the acting user (machine requests of `chat.*` ops only the chat routes make; idempotent by `commandId`), task start/link with a claim bound to the exact chat and machine (closed or held tasks refused; settled with the creation), and a durable per-chat transcript (`items?after=`, tombstones). Worker `WorkerChats` (`backend/worker/chats.ts`) provisions every Space folder (root mode, serialized per Space), links a local project, runs chats through the daemon's own `chat.create`/`chat.send`/`run.cancel` and ACP queue, and reports items, truncations and run status through a durable acknowledged outbox. Worker claims now must name a backend chat of the Space on that machine. Stage 6 resolved settings give the worktree branch prefix. Contract: `apps/daemon/src/backend/README.md` → Chats. Gaps: live ACP smoke through the backend, attachments/edit/fork/steer of routed chats, push of transcript changes, archive retention from resolved settings, desktop (Stage 7); a routed chat reuses a local project the owner already linked to the Space; a command pending past its hour expires while later ones run.
**Commits:** `1699e93de` — chat routing, transcript and task start; `212095e8a` — review fixes (agent claim/release of its own routed task); follow-up commit — create-retry conflict and creation-only claim settlement. Checked: backend chat/tasks/machines/settings/provisioning tests 43 pass, daemon and protocol typecheck, Biome clean. Follow-ups: `9b883a08e`, `72d9507dc` (steer, small attachments, edit, fork, ordered delivery and retention); `d8e86160c`, `4cb02cca7` (explicit questions/approvals); `b56916340`, `cee6ca338` (idempotency, shared history safety). Parent checked 7 chat tests/105 assertions. In Review: no live provider, desktop execution UI, large attachments or extended context.

## Stage 6 — Scope settings and identity across clients and machines

**Depends on:** Stage 1, Stage 3
**Tasks:** `CLO-646`

**This stage:** Define device UI, member preferences, team policies, Space overrides and worker-local configuration. Resolve policy and preferences deterministically, with worker capabilities and local secrets never synchronized as global settings. Namespace credentials per account/backend; preserve provider availability and per-machine quota selection.

- [ ] Complete
  - [ ] Change member preferences once and observe them on two machines
  - [ ] Team/Space policy cannot be overridden by unprivileged members
  - [ ] Machine-specific paths, tokens and installed models remain local

**Read**

- `apps/daemon/src/providers` — relevant existing boundary and constraints.
- `research/ownership.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/db/appSettings.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/config.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/renderer/stores` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/agents.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/domain.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Change member preferences once and observe them on two machines; Team/Space policy cannot be overridden by unprivileged members; Machine-specific paths, tokens and installed models remain local.
**Verify:** Settings precedence and isolation tests; two worker clients with different models and paths.
**Commits:** `aa35bb457` — scoped settings API and worker resolution; parent checked 8 tests / 29 assertions exit 0. Execution consumes branch prefix and archive retention. Desktop member attribution preference is wired; broader settings integration remains Review.

## Stage 7 — Deliver one desktop across backends and machines

**Depends on:** Stage 2, Stage 5, Stage 6
**Tasks:** `CLO-647`

**This stage:** Replace the global environment switch with simultaneous per-Space backend routing and per-chat machine routing. Default local install starts both roles; add self-hosted backend and paired machines. List only authorized machines and group personal/team availability. Create chat and worktree in one flow; route files, terminals, Git, previews, browser and docs by machine rather than selected global daemon. Backend change leaves old data in old namespace, with no migration or destructive deletion.

- [ ] Complete
  - [ ] One desktop displays local and self-hosted Spaces together
  - [ ] Create and continue a chat on remote Linux or Mac while local chat remains usable
  - [ ] A disconnected worker leaves permitted history/tasks readable and machine operations clearly unavailable
  - [ ] Changing backend does not move/delete old data
  - [ ] Open an existing authorized Space from any connected backend without a local project, alongside local Spaces

**Read**

- `apps/desktop/AGENTS.md` — relevant existing boundary and constraints.
- `research/topology.md` — current behavior and ownership.

**Files**

- `apps/desktop/src/renderer/root.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/renderer/daemon` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/renderer/features` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/main/remote/service.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/main/remote/connection.ts` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** One desktop displays local and self-hosted Spaces together; Create and continue a chat on remote Linux or Mac while local chat remains usable; A disconnected worker leaves permitted history/tasks readable and machine operations clearly unavailable; Changing backend does not move/delete old data.
**Verify:** Focused renderer and main tests; real Electron two-backend/two-machine workflow, including file and terminal routing.
**Changes:** Slice 1 (foundation): main starts the local backend (`apps/desktop/src/main/backends/`) detached with its own data folder (`backendDataDir`) and lifecycle, replaces an older one only after verifying it is this folder's backend, and pairs this computer's worker with it. Self-hosted connections keep a keychain-encrypted member credential in main; the window names a connection by id and main forwards allowlisted `/v1` requests (`window.desktop.backends`, contract `apps/desktop/src/shared/backends.ts`). Leaving revokes this computer on the backend, or keeps the revocation pending. Daemon worker routes (`/v1/backend-worker`: memberships, pair, leave, project links). Settings: Backends and Machines pages; Space backend section read-only (`SPACE_BACKEND_LINKING_ENABLED` off until boards and chats route). Seams for the next slices: `research/desktop-routing.md`. Next: (2) board on backend routes for linked Spaces (no alternate task APIs: archive, delete and comment edit wait for Stage 2 parity), then enable linking; (2b) open backend-only Spaces in the sidebar with the same sources (required Stage 7 outcome); (3) daemon marks routed mirror chats so the desktop hides them, one link per Space; (4) backend chats read-only (transcript poll, offline read); (5) create, send, cancel and task start with machine choice; (6) machine-scoped side panels without a general relay.
**Commits:** `2606f3cbd` main/daemon foundation; `f3d4270a0` Settings pages; `60c1a50cc` stale backend replacement, revoke on leave, pairing answer cap; `f5cfb3543` routing research. Checked: desktop focused vitest 688 passed / 1 skipped, desktop and daemon typecheck, daemon backend tests 34 passed after merging `clowdy/dev`. Independent reviews: main/daemon (2 defects fixed), renderer (6 defects fixed). Follow-ups: `5a1cefc6c`, `a0c49003c` linked task board and parity; `58a90e144` backend-only Space collaboration modal; `5d31dd10c` GET-only chat history. Parent typecheck and backend/board-focused 178 tests passed, one skipped. Linking UI remains disabled; local and linked task paths coexist. Normal rail integration, create/continue chat and machine-side panels are not implemented; no Git identity UI. Not run: real Electron app, real keychain, Windows. Review, not complete.

## Stage 8 — Team GitHub integration with personal account choice

**Depends on:** Stage 2, Stage 3, Stage 4, Stage 6, Stage 7
**Tasks:** `CLO-648`

**This stage:** Reuse native Git and existing optional repository-scoped GitHub work. Add backend-owned team GitHub App installation grants, scoped to allowed Space repositories; issue short-lived operation-scoped authorization to eligible workers without exposing reusable credentials to other members. Changes lets user choose personal account or team integration; honor actual repo permissions and never silently fall back. Keep personal access private during shared chat continuation.

- [ ] Complete
  - [ ] Authorized team member clones/pushes/creates PR without configuring GitHub separately on every host
  - [ ] User can select personal account for Changes when authorized
  - [ ] Denied repository, revoked grant and another member continuing chat cannot use prior user's credentials

**Read**

- `apps/daemon/src/git/nativeCreatePullRequest.ts` — relevant existing boundary and constraints.
- `research/ownership.md` — current behavior and ownership.

**Files**

- `apps/daemon/src/github` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/git/githubRemote.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/git/createPullRequest.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `packages/protocol/src/github.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/renderer/features` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Authorized team member clones/pushes/creates PR without configuring GitHub separately on every host; User can select personal account for Changes when authorized; Denied repository, revoked grant and another member continuing chat cannot use prior user's credentials.
**Verify:** Scoped credential tests and live granted/denied GitHub test repositories; reuse CLO-635 evidence, not assume its live checks passed.
**Backend slice:** Grant configuration and one-use worker authorization service implemented independently of Stage 7; see [service contract and remaining wiring](github-service.md). Stage acceptance stays open: worker Git/PR routing, Changes selection and live GitHub review are not delivered by this slice. Follow-up `eb1ebb8b` adds concrete installation issuer, trusted key configuration, admin HTTP/CLI binding provisioning and typed machine execution hook. Independent review fixed expiry race; 26 focused GitHub/settings tests (216 assertions), daemon typecheck, scoped Biome and whitespace checks passed. No live GitHub calls or full suite.

**Commits:** `64f89837` — backend installation binding, repository grants, scoped worker authorization and trusted execution hook. Independently reviewed; 14 GitHub/settings tests and 97 native Git/PR tests passed, daemon/protocol typechecks and scoped Biome passed. See service handoff for execution and UI gaps.

**Execution follow-up:** `75bf7a1d` adds real ephemeral worker Git and backend PR execution; `9be21272` integrates the authorized Stage 5 contracts; `4948fbe9` binds execution to private-chat access, pinned machine/workspace and portable folder mapping, and wires the production worker resolver. Independent safety review completed. Integrated eight-suite run passed 57 tests/441 assertions; daemon typecheck, scoped Biome and whitespace checks passed. Reviewer separate run had one Git signing-agent fixture failure, while the integrated run passed it. No live GitHub/full suite. Initial team clone still needs explicit identity gating before Stage 5 native chat provisioning; Changes selection and live acceptance remain open.

**Initial onboarding follow-up:** `42448c70` closes native-before-team root clone: exact per-folder `gitIdentities` required before provisioning, owner-only explicit personal mode, all team grants checked before scoped clone, durable chat creation afterward, worker refuses native team clones. Root first-clone fixture uses real worker resolver/provisioner and WorkerChats with local Git only; retries reuse mappings. Independent review complete. Final 9-suite run: 52 tests/377 assertions passed; daemon/protocol typechecks, scoped Biome, whitespace checks passed. Team worktree creation explicitly fails closed until scoped worktree fetch is wired; Changes UI and live GitHub acceptance remain Review.

**Team worktree follow-up:** `32f17c06` integrates `clowdy/dev` at `e5f65c859`; `2e46fe3e` supersedes the previous team-worktree restriction. Initial worktree selected repository requires clone+fetch grants before any network; scoped origin fetch precedes durable create, local base is pinned to a verified full commit, and actual first-turn checkout does not use native fetch. Scoped fetch prunes stale remote bases; hash/branch-name collisions cannot retarget the checkout. Independent review and integrated 12-suite rerun passed 112 tests/793 assertions; daemon/protocol typechecks, scoped Biome and whitespace checks passed. Earlier combined prune fixture failed once (mechanism unestablished); isolated and combined rerun passed with safe local diagnostics. No live GitHub. UI/live deployment acceptance remain Review.

## Stage 9 — Package and verify the integrated architecture

**Depends on:** Stage 7, Stage 8
**Tasks:** `CLO-649`

**This stage:** Ship the same role contracts for local desktop and headless hosts; provide cross-platform host instructions, startup/shutdown, explicit backend selection, separate data directories and backup semantics. Prove a thin client can use backend APIs without a local daemon (test harness, not an application). Remove obsolete global-switch and duplicated canonical-data paths rather than maintain migration compatibility.

- [ ] Complete
  - [ ] Local first-run needs no network or account setup
  - [ ] Self-hosted backend and Linux/macOS/Windows execution roles can connect independently; direct IP/Tailscale works with authenticated transport
  - [ ] Thin-client harness reads tasks/history, selects an authorized machine and continues a chat
  - [ ] Document actual tested platforms and failure behavior; no compatibility layer for prior DB

**Read**

- `apps/daemon/AGENTS.md` — relevant existing boundary and constraints.
- `research/topology.md` — current behavior and ownership.

**Files**

- `apps/daemon/server/README.md` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/main.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/daemon/src/daemon.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `apps/desktop/src/main/remote/install.ts` — stage-owned integration surface; inspect actual callers before extracting.
- `clowdy` — stage-owned integration surface; inspect actual callers before extracting.
- `README.md` — stage-owned integration surface; inspect actual callers before extracting.

**Done when:** Local first-run needs no network or account setup; Self-hosted backend and Linux/macOS/Windows execution roles can connect independently; direct IP/Tailscale works with authenticated transport; Thin-client harness reads tasks/history, selects an authorized machine and continues a chat; Document actual tested platforms and failure behavior; no compatibility layer for prior DB.
**Verify:** Integrated scenario matrix with real packaged desktop and headless host(s), thin harness, provider smoke, outage and access tests; full gate only with project-required approval.
**Headless slice (`CLO-650`):** Linux server package runs `daemon` and/or `backend` roles (`install --roles`, `roles set`), each with its own unit, settings file and data folder; fixed backend port; backend backups, role-aware upgrade/rollback, `backend admin` and `machine pair` wrappers; macOS/Windows headless instructions in `apps/daemon/server/README.md` (not run there). Docker Ubuntu 24.04 arm64 smoke covered install, pairing, restart reconnect, backups, upgrade, broken-backend rollback, role changes and purge. Remaining for this stage: thin-client harness, desktop packaged run with Stage 7, TLS/Tailscale remote worker, x64 host, outage/access matrix.
**Commits:** `07288af88` — headless Linux package roles; `592668a8a` — disposable Ubuntu arm64 package and thin-client harness. Agent verified TLS hostname/direct IP, certificate rejection, offline reads and reconnect; no Tailscale, x64, macOS/Windows or live providers. Desktop and integrated upgrade/rollback/purge remain unverified. Review.


## Integrated verification and remaining work

At `a39391939`, parent daemon typecheck and 126 backend/provisioning/server role tests passed (865 assertions, exit 0). Desktop typecheck and 178 focused tests passed (one skipped, exit 0). Package smoke and thin-client tests were run on disposable Ubuntu arm64 Docker hosts by the Stage 9 thread; the final desktop package, full repository suite, live provider and live GitHub were not run. No changes to the running app or main checkout. The epic is incomplete: desktop has collaboration and read-only history, not the full distributed execution flow; default local Spaces have not switched wholesale to the new canonical backend. Remaining stages are in Review, with the exact gaps on the tasks.

**Follow-up:** [Remaining work and tracker tasks](remaining.md). This list records the UI and acceptance gaps, rather than reopening completed foundation work.
