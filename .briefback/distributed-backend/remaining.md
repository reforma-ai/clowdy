# Distributed backend — remaining work

**Epic:** `CLO-177`  
**Baseline:** existing implementation and evidence in [plan.md](plan.md), revision `84e74335b`.  
**Scope:** complete the ordinary multi-backend desktop collaboration experience and verification. Preserve existing authorization boundaries; no cloud signup, old database migration, generic remote command relay, or implicit personal credential fallback.

The temporary Shared Spaces dialog and read-only chat history are partial UI, not the agreed product experience. The next priority is a coherent normal Space navigation and collaboration UI, with backend choice per Space and clear machine availability. The parent stages remain in Review until their follow-up outcomes are verified. No new implementation is authorized by this plan alone.

## 1. Unify Space navigation and shared task boards

**Task:** `CLO-651` (parent `CLO-647`)

**Depends on:** None

Replace the temporary shared-space dialog with the ordinary Space navigation and full task board. List local and authorized remote Spaces together; open backend-only Spaces without a local folder; support full existing task board, comments, labels, archive, assignees and references where portable. Keep clear unavailable states for machine-dependent features.

- [x] **Done when:** Fixture with two backends, same-named Spaces and revoked membership; no duplicate local Space or task writes; UI tests and isolated Electron review.

**Read / likely integration surfaces:** `apps/desktop/src/renderer/features/backends/SharedSpaces.tsx`, `apps/desktop/src/renderer/shell/ProjectSelect.tsx`, `apps/desktop/src/renderer/features/tasks/Screen.tsx`

**Commits:** `e94051ea6` — normal navigation and board; 34 parent tests, typecheck, isolated Electron. Done. Startup restoration remains a product gap.

## 2. Integrate shared conversation history into normal chat navigation

**Task:** `CLO-652` (parent `CLO-647`)

**Depends on:** `CLO-651`

Replace the temporary read-only history dialog with the normal chat rail and conversation surface. Display authorized conversations, chronological text and existing supported item types, task links, actor and machine badges, and explicit offline/read-only states. Do not expose unsupported controls or machine data.

- [x] **Done when:** Two backends and a revoked membership fixture; user can find and read permitted chats when the machine is offline; private histories remain isolated in the UI.

**Read / likely integration surfaces:** `apps/desktop/src/renderer/features/backends/SharedHistory.tsx`, `apps/desktop/src/renderer/features/chats`, `apps/desktop/src/renderer/stores/ProjectState.ts`

**Commits:** `01a4c5e93` — normal read-only history; 4 parent tests, typecheck, isolated Electron. Done.

## 3. Design machine selection and unavailable states for distributed chats

**Task:** `CLO-653` (parent `CLO-647`)

**Depends on:** `CLO-651`, `CLO-652`

Finish the user experience for creating a chat: present the authorized machine list grouped by personal/team, machine status and capabilities, workspace mode and explicit Git identity/defaults. Define the safe product interaction boundary and review which existing operations can be exposed; unsupported controls must remain unavailable. No generic remote command or bypass.

- [ ] **Done when:** Review interactive mock and fixture tests for machine selection, owner/member visibility, offline states and disabled features; confirm scope before implementing further execution controls.

**Read / likely integration surfaces:** `apps/desktop/src/renderer/features/backends/MachinesPage.tsx`, `apps/desktop/src/renderer/features/chats`, `.briefback/distributed-backend/github-service.md`

**Commits:** `6bd239993` — [compact machine-picker specification](machine-picker.md); implementation and interactive mock still absent, Review.

## 4. Expose shared preferences in normal Settings

**Task:** `CLO-654` (parent `CLO-646`)

**Depends on:** `CLO-651`

Extend current member attribution preference to supported member, team and Space preferences and policies in the existing settings UI. Present inherited versus overridden value; nonadministrators cannot edit team policy. Keep device and machine-specific settings local.

- [x] **Done when:** Two user fixtures across two backend connections; settings precedence, read-only policy and access revocation; no repeated machine credential configuration.

**Read / likely integration surfaces:** `apps/desktop/src/renderer/features/backends/SharedSpaces.tsx`, `apps/desktop/src/renderer/features/settings`, `packages/protocol/src/backendSettings.ts`

**Commits:** `dce63dac6` — scoped settings, 8 daemon and 4 desktop parent tests, typecheck. Done. Provider/delegation execution integration remains at parent stage.

## 5. Make backend canonical for local and shared Spaces

**Task:** `CLO-655` (parent `CLO-647`)

**Depends on:** `CLO-651`

Make a fresh local installation use its local backend for collaboration data by default, and allow each Space to choose a different backend without moving or deleting old data. Remove duplicate collaboration authority only after parity is established; no legacy DB migration. Preserve explicit machine-dependent unavailable states rather than hiding errors.

- [ ] **Done when:** Fresh isolated installation creates a Space and task on local backend; separate self-hosted Space uses its own backend; switching retains previous backend data; no duplicate canonical rows.

**Read / likely integration surfaces:** `apps/desktop/src/main/backends/localBackend.ts`, `apps/desktop/src/renderer/features/backends/taskSource.ts`, `apps/daemon/src/backend/store.ts`

**Scoped implementation:** A new folder-backed Space from a desktop window on this computer provisions a Space in the automatically started local backend's single team, grants the already paired owner machine through the existing owner route, then adds the local project with its backend link in the same command. If preparation fails, the local project is not created. An existing local project can select an existing member-visible Space with a pre-existing grant to the paired machine; no remote enrollment or grant is made. The old backend keeps all its data. Local chats, folders, machine state and agent tool implementation remain unchanged.

**Checks:** Focused renderer tests cover provisioning, unavailable preparation, authorization refusal, changing the link and task-source writes. A disposable daemon and two independent in-process backend stores confirm that linked project creation and link replacement refuse local task creation, and retain each backend's own task with zero local task rows.

**Remaining:** The automatically created Personal project and existing unlinked projects remain legacy local. The existing worker membership-removal path drops links; durable fail-closed task authority after unpairing requires separate work. The backend Space is created before the daemon project command, so a failure or canonical-path duplicate can leave an empty authorized backend Space; no destructive cleanup or automatic migration is performed. Packaged first launch and visual Electron verification are not covered by these fixtures. This is not a complete collaboration cutover.

## 6. Expose personal and team GitHub identity in Changes

**Task:** `CLO-656` (parent `CLO-648`)

**Depends on:** `CLO-651`

Design and implement the ordinary identity selector and grant visibility in Changes. Show only eligible choices, personal identity private and team grants repository-scoped; denied and unavailable operations are clear with no fallback. Keep secrets out of renderer and user-visible results.

- [ ] **Done when:** UI fixtures verify selector preferences, owner-only personal choice on shared context and denied/revoked states; no real account writes in automated tests.

**Read / likely integration surfaces:** `apps/desktop/src/renderer/features`, `packages/protocol/src/backendGithub.ts`, `.briefback/distributed-backend/github-service.md`

**Commits:** None. No working Changes identity selector, Review.

## 7. Review transcript retention and participant consistency

**Task:** `CLO-657` (parent `CLO-645`)

**Depends on:** None

Close known conversation data integrity gaps: delayed transcript attribution, fork provenance and missed history recovery; verify that private history remains private and archived history is readable without machine availability. Document limits for oversized attachments and unsupported context.

- [ ] **Done when:** Focused data consistency and access tests including disconnect, stale response, edit and membership removal; no real provider or user data.

**Read / likely integration surfaces:** `apps/daemon/src/backend/chats.ts`, `apps/daemon/test/backend-chats.test.ts`

**Commits:** `b0aeb82d4` — fork sender snapshot, 12 backend tests/133 assertions and typecheck passed. Review for delayed restart and broader retention checks.

## 8. Verify packaged desktop and headless compatibility

**Task:** `CLO-658` (parent `CLO-649`)

**Depends on:** `CLO-651`, `CLO-652`, `CLO-654`, `CLO-655`, `CLO-656`, `CLO-657`

Verify integrated fresh install, backend and daemon role packaging, backup and rollback, authorized collaboration UI, offline read behavior and version mismatch. Use disposable fixtures and record actual macOS/Windows/Linux x64/arm64 coverage and unavailable test platforms.

- [ ] **Done when:** Packaged desktop smoke with temporary directories and test backend; repeat headless package smoke after integration; verify certificate trust and denied access; record remaining real-platform gaps.

**Read / likely integration surfaces:** `apps/daemon/server/README.md`, `apps/daemon/server/test-host/thin-client.ts`, `apps/daemon/scripts/bundle.ts`, `apps/desktop/AGENTS.md`

**Commits:** No code changes. At `c7e31427be`: 195 desktop and 128 daemon tests passed, Linux arm64 package and isolated Ubuntu role smoke; hidden Electron verified collaboration. Actual packaged desktop first launch, TLS/lifecycle and other OS/architectures remain Review.

## 9. Verify GitHub integration on authorized test repositories

**Task:** `CLO-659` (parent `CLO-648`)

**Depends on:** `CLO-656`

Review live permission behavior on isolated, explicitly authorized GitHub test repositories: one granted and one denied; confirm credential revocation and no personal fallback. Do not use production repositories or personal accounts without explicit consent.

- [ ] **Done when:** Record provider-side scope evidence and UI denial; if fixture access unavailable, leave Review and specify needed test setup.

**Read / likely integration surfaces:** `apps/daemon/test/backend-github-issuer.test.ts`, `.briefback/distributed-backend/github-service.md`

**Commits:** None. Review pending authorized GitHub App and granted/denied disposable test repositories.


## 10. UI quality audit

**Task:** `CLO-661` (parent `CLO-647`)

- [x] Visual inspection and targeted polish of Backends, Machines, Spaces, shared preferences, task board and history in hidden Electron. Removed repetitive text, aligned controls, fixed raw IDs, same-named Space icon distinction, and message attribution spacing.

**Commits:** `a86954edc`, `2acb942f0`. 136 chat/navigation/stream tests and 118 backend/settings/dialog tests passed, plus desktop typecheck and scoped Biome. Light/dark and narrow fixtures; no Windows or live backend. Screenshot references and exact gaps are on the task.
