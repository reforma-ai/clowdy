# Unified machine connections

> Keep this plan current. Complete a stage only after verification, review and commit. Record tested revisions, commands, results and gaps.

**Goal:** Use one collaboration-backend model for personal and organization machines, including remote machines attached to a local backend; retire Direct.

**Approach:** Preserve the existing separation between collaboration data and execution. Reuse authenticated machine enrollment, scoped backend membership and the existing chat lifecycle. Keep local projects and data intact, and expose only supported, authorized operations in the desktop UI.

**Tasks:** CLO-682

**Related tasks:** CLO-177, CLO-643, CLO-647, CLO-653, CLO-655, CLO-662, CLO-665.

## Decisions

- Direct has no known users and need not be maintained as a product mode.
- Local backend remains private by default. Network access is explicit and requires trusted TLS and authenticated membership.
- The same machine onboarding model applies to local and hosted backends. A machine is attached to a specific backend account; organization sharing and Space grants remain separate.
- Machine selection belongs beneath the new-chat composer alongside workspace selection. It is fixed when a chat is created.
- Existing Spaces, chats, tasks, repository data and local credentials are preserved; connecting another backend never migrates them automatically.
- Use existing scoped product operations; no generic remote command proxy, unrestricted filesystem exposure or automatic credential fallback.
- The user performs final checks on their own machines. Development verification uses disposable data and focused tests.
- Shared workers are dedicated disposable team environments, not per-member OS sandboxes.
- A direct-TLS public beta requires deployment hardening and independent defensive review, and the user controls actual deployment.

## Out of scope

- Cloud account registration, hosted service provisioning or automatic NAT traversal.
- Compatibility with the old Direct connection mode as a user-facing feature.
- Automatic migration of existing local project data to an external backend.
- Broad remote execution interfaces beyond established product contracts.

## Stage 1 — Local backend connection policy

**Depends on:** None.

**Tasks:** CLO-683.

**This stage:** Define and validate the local backend's network configuration, identity and trust lifecycle. Keep local startup automatic and network exposure off unless explicitly configured; refuse invalid configurations and preserve the existing access boundaries.

- [x] Complete
  - [x] Explicit connection settings and meaningful validation errors
  - [x] Existing account and machine grants remain enforced
  - [x] Local-only startup and existing local data remain unaffected
  - [x] Network configuration changes have predictable recovery behavior

**Read**

- `apps/daemon/src/backend/README.md` — transport and identity model.
- `apps/daemon/server/README.md` — already supported deployment settings.
- `apps/desktop/src/main/backends/localBackend.ts` — local service lifecycle.
- `apps/desktop/src/renderer/features/backends/BackendsPage.tsx` — current local and hosted connection UI.

**Files:** Existing backend configuration and local backend lifecycle modules; add tests beside their owning module.

**Done when:** Local-only behavior is unchanged and an explicitly configured disposable backend accepts only permitted authenticated connections with verified transport.

**Verify:** Focused backend configuration and authorization tests, desktop local backend tests, affected typechecks and lint. No real network or user data.

**Commits:** e927b96cf — opt-in local backend TLS listener. Checked: 38 daemon tests, 22 desktop tests, daemon typecheck, scoped lint and diff; independent review passed. Desktop typecheck blocked by missing Mermaid dependency; packaged and physical-machine verification pending. See stage1-evidence.md.

## Stage 2 — Unified machine directory and enrollment

**Depends on:** Stage 1.

**Tasks:** CLO-684.

**This stage:** Make the Machines surface consistently identify the backend and account that owns a machine. Reuse existing registration, personal/shared visibility and revocation rules.

- [x] Complete
  - [x] Clear backend choice and enrollment status
  - [x] Personal and organization machines are distinguished
  - [x] Offline, revoked and failed enrollment states are clear
  - [x] A machine attached to multiple backends has distinct identities there

**Read / Files**

- `apps/desktop/src/renderer/features/backends/MachinesPage.tsx`
- `apps/desktop/src/renderer/features/backends/PairMachine.tsx`
- `apps/desktop/src/renderer/features/backends/backendsStore.ts`
- `apps/daemon/src/backend/worker/README.md` is not required; use the Machines section in `apps/daemon/src/backend/README.md`.

**Done when:** Synthetic two-account, two-backend fixtures demonstrate correct visibility, enrollment and revocation without changing existing account access.

**Verify:** Focused Machines and backend access tests, affected typechecks and lint.

**Commits:** 53bdbd6a8 — unified enrollment and account-scoped directory. Checked: 127 desktop tests, 17 daemon tests, desktop typechecks and scoped lint; independent review passed. Live UI, physical and packaged verification pending; see stage2-evidence.md.

## Stage 3 — Chat creation and history

**Depends on:** Stage 2.

**Tasks:** CLO-685, CLO-653, CLO-647.

**This stage:** Complete the new-chat flow around the established chat lifecycle, with backend-authorized machine choices and reliable workspace availability. Keep existing chat history readable independently of machine availability.

- [x] Complete
  - [x] New-chat machine picker reflects the current Space and its available operations
  - [x] Chat identity and workspace stay fixed after creation
  - [x] Existing supported chat operations use the correct authorized context
  - [x] Unsupported or unavailable actions have clear states
  - [x] Existing local chat behavior is preserved

**Read / Files**

- `.briefback/distributed-backend/machine-picker.md`
- `apps/desktop/src/renderer/features/chats/MachinePicker.tsx`
- `apps/desktop/src/renderer/features/chats/Composer.tsx`
- `apps/desktop/src/renderer/features/backends/SharedHistory.tsx`
- `packages/protocol/src/backend.ts`
- `apps/daemon/src/backend/README.md`

**Done when:** Fixture-based new-chat and history flows preserve backend, Space, machine and account identity; unauthorized and offline circumstances never appear as successful actions.

**Verify:** Focused composer, history, access and workspace fixtures, scoped lint and typechecks; visual review of the new-chat row.

**Commits:** 6ce9d2d3a — selected machine shared chat creation and linked local Space history. Checked: 381 focused desktop tests, typechecks, scoped lint, independent review of both slices and regression for disappearing machine. Live and physical workspace verification remain pending; see stage3-evidence.md.

## Stage 4 — Audit interaction parity

**Depends on:** Stage 3.

**Tasks:** CLO-686.

**This stage:** Inventory the existing Direct surfaces and compare them with supported scoped collaboration operations. Preserve established local behavior; unsupported remote features remain clearly unavailable until a separately reviewed contract exists.

- [x] Complete
  - [x] Inventory chat, file, terminal, Git, workspace and provider UI consumers
  - [x] Each surface uses the appropriate existing authority or shows its availability
  - [x] GitHub identity selection and permissions remain consistent
  - [x] No generic remote access mechanism or silent fallback is introduced

**Read / Files**

- `apps/desktop/src/renderer/features/remote/remoteStore.ts`
- `apps/desktop/src/renderer/features/remote/remoteGuards.test.tsx`
- `apps/desktop/src/renderer/features/changes/gitHubPolicy.ts`
- `.briefback/distributed-backend/github-service.md`
- `apps/desktop/src/renderer/daemon/`

**Done when:** Every former Direct UI surface has an explicit disposition and the supported flows pass focused acceptance checks.

**Verify:** Focused affected desktop fixtures, backend access tests and typechecks.

**Commits:** bccce46fc — scoped shared chat controls and local UI guard. Checked: 3241 desktop tests, desktop typecheck, scoped lint and independent review. Audit records unsupported surfaces and gaps; no physical or live UI check. See stage4-evidence.md.

## Stage 5 — Retire Direct

**Depends on:** Stages 3 and 4.

**Tasks:** CLO-687, CLO-662, CLO-665.

**This stage:** Remove Direct as a product connection mode, its settings and unused connection-specific code after checking references. Preserve the local execution communication used internally by Desktop and preserve existing data.

- [x] Complete
  - [x] Remove the Direct onboarding and environment-switching UI
  - [x] Remove unused Direct-specific settings and code after auditing consumers
  - [x] Existing persisted records cannot delete or replace local Spaces
  - [x] Update documentation and supersede earlier Direct task scope

**Read / Files**

- `.briefback/distributed-backend/desktop-connection-onboarding.md`
- `apps/desktop/src/renderer/features/remote/`
- `apps/desktop/src/main/backends/`
- `apps/daemon/server/README.md`

**Done when:** The product presents one machine connection model and local operation still works without external network enrollment.

**Verify:** Reference audit, focused onboarding/navigation fixtures, affected typechecks and lint.

**Commits:** 89e4ea211 — retire Direct, preserve SSH/local routes and legacy records. Checked: 569 desktop tests and 133 daemon tests, one existing skip; affected types, scoped lint, independent reviews. Live SSH, packaged and Windows unverified; see stage5-evidence.md.

## Stage 6 — Backend connection through SSH

**Depends on:** Stage 5.

**Tasks:** CLO-688.

**This stage:** Allow Desktop to connect to an existing collaboration backend on a remote host's loopback using a managed SSH tunnel. Backend authentication and identity remain independent of SSH. Reuse host-key verification, native SSH credentials and connection lifecycle. Direct HTTPS remains available; neither a public backend listener nor terminal commands are required.

- [x] Complete
  - [x] Add, edit, reconnect and remove SSH backend connections in Settings
  - [x] Verify host identity and backend account authentication independently
  - [x] Keep the backend identity stable across tunnel restarts and local port changes
  - [x] Preserve existing local and HTTPS connections
  - [x] Document co-located backend and daemon setup and limitations

**Read / Files**

- `apps/desktop/src/main/remote/` — existing managed SSH transport and host trust
- `apps/desktop/src/main/backends/` — connection lifecycle, account sign-in and credential storage
- `apps/desktop/src/renderer/features/backends/` — backend settings and onboarding
- `apps/desktop/src/shared/backends.ts` — connection data contract

**Done when:** Desktop can manage a verified SSH tunnel to a disposable remote backend without exposing its listener; invalid host or backend credentials fail closed and existing connections remain unaffected.

**Verify:** Focused SSH lifecycle, backend connection and renderer fixture tests, affected typechecks and lint; independent review.

**Commits:** f0774a8dc — managed SSH backend connection. 329 focused tests, desktop typecheck, scoped lint and independent review passed; native SSH/visual/packaged/Windows checks pending. See stage6-evidence.md.

## Stage 7 — Integrated review

**Depends on:** Stage 6.

**Tasks:** CLO-689, CLO-690, CLO-691, CLO-692, CLO-704 (independent defensive security review, remediation and beta acceptance).

- [x] Complete
  - [x] Independent review of authorization and data preservation
  - [x] Opus interface and product copy review
  - [x] Disposable packaged backend and worker lifecycle acceptance with separate accounts
  - [x] Record remaining user-run platform checks and update task statuses

**Read:** This plan, `.briefback/distributed-backend/remaining.md`, and stage evidence.

**Done when:** Supported flows are verified against the integrated candidate and unsupported features are documented accurately.

**Verify:** Focused integrated suites, affected typechecks and lint, disposable visual checks. Full monorepo suite and real installations remain subject to the project's release process.

**Commits:** 1b03c757b — preserve SSH backend settings across IPC; 35 IPC tests and desktop types passed. 819fdaed3 — membership and machine ownership boundaries; 26 focused tests and daemon typecheck passed. 45057bdfc — beta defensive hardening; 353 tests passed, 1 existing skip, daemon typecheck and scoped lint passed. Independent final review ran 122 local daemon and 228 focused desktop tests (all passed), built both Linux packages, and verified arm64 packaged systemd lifecycle in a disposable environment. Conditional GO for direct-HTTPS public beta under documented deployment requirements; not a security certification. 0e3df14e0 — deployment conditions documented. a7854b06d — UI acceptance fixes following Opus review: 478 desktop tests, types, scoped lint and independent review passed; isolated Electron captures succeeded after duplicate-key fix.

**Open acceptance:** installed/packaged Desktop visual acceptance, dark theme, native Windows SSH, a real provider run and GitHub App push remain unverified. Remote files, terminal, Git status/diff and other unsupported collaboration operations remain out of scope until scoped contracts exist. See local security review and beta acceptance records.
