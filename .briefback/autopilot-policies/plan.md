# Granular Autopilot Policies, Review Gates, and PR Triage

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Replace the binary `Autopilot On/Off` chat mode with three clear states (`Off / Safe / Full`) backed by per-chat `Review` and `Delivery` policies, split-pill composer UI, thread-aware PR linking, and a capped background PR triage loop.

**Approach:** Keep `ChatMode` (`'autopilot' | 'default'`) for backwards compatibility and add structured `AutopilotPolicy` on each chat (`level: 'off' | 'safe' | 'full'`, `review`, `delivery`) that drives provider permission escalation, browser site approvals, system prompts, and role invocation (`review`, `design`/`qa`). Build the two-zone split control and popover in Desktop, link PRs created by descendant worktree threads back to the parent chat, and run PR triage (`CI`, conflicts, comments, `autoReply`, `mergeWhenReady`) in a dedicated background daemon stage.

**Decisions**

- **Three visible states (`Off / Safe / Full`) without a fourth `Custom` label:** `Off` uses `default` mode (`ask_user` enabled) and disables auto-review and auto-delivery; `Safe` runs autonomously with non-destructive defaults (`Code review` on, `Visual review` off, `Delivery: keep`) and keeps its `Safe` pill label even when inner checkboxes are customized; `Full` unlocks all options and full tool/site access. Revisit if users ask to distinguish customized `Safe` presets visually.
- **Permission mapping for `Safe` vs `Full`:** In `Safe`, resolve the provider's `auto` permission preset when supported (falling back to `full` only when a provider lacks `auto`) and silently deny out-of-bounds approvals when interactive prompts are disabled, while gating autonomous browser site access on `review.visual`. In `Full`, run with the `full` permission preset (`answer: 'allow'`) and full site access.
- **Chat-level `Review` and `Delivery` policies:** `Review` exposes `code` (`review` role) and `visual` (`design`/`qa` role + browser access), linking configuration to `Settings -> Delegation` role `instructions`. `Delivery` is an adaptive exclusive choice (`keep`, `push`, `merge-checkout`, `pr`) that omits unavailable options (such as `merge-checkout` on the main checkout, `push`/`pr` without a remote, and `Delivery` altogether without git). In `keep` mode, agents commit normally on the current branch rather than leaving worktree edits unstaged.
- **Chat-level PR triage with filter and cap:** `Open PR` reveals `Triage PR` (`bots` vs `all` comments filter + `autoReply` toggle) and `Merge when ready` inside `Delivery`. Daemon polls open chat-linked PRs on a background interval with a consecutive cycle cap (5 cycles per PR) before pausing and alerting the user, preventing infinite bot ping-pong.
- **Work in the current worktree (`kachurun/hide-new-worktree-tidy-up`):** Explicitly chosen by the user for this feature; keep Stage 4 PR triage clearly separated from earlier stages.

**Reuse:** `delegationProfiles` / `DelegationSettings` (`packages/protocol/src/commands.ts`), `modePermissions` (`apps/daemon/src/providers/permissions.ts`), `AgentRegistry` (`apps/daemon/src/engine/acp/registry.ts`), `NativePullRequest` (`apps/daemon/src/git/nativePullRequest.ts`), `GitService` (`apps/daemon/src/git/service.ts`), `SplitButton` / `Popover` / `ToggleButtonGroup` / `Checkbox` / `RadioGroup` (`packages/components`), `BranchPullRequestList` (`apps/desktop/src/renderer/features/changes/BranchPullRequestList.tsx`), `RemoteMenu` (`apps/desktop/src/renderer/features/changes/RemoteMenu.tsx`).

## Out of scope

- Per-PR independent triage settings UI on every PR card (settings live at the chat level in this iteration).
- Leaving changes uncommitted in the working tree as a special `keep` sub-mode on `main`.
- A fourth `Custom` pill state label.

## Stage 1 — Protocol, Daemon Policy, Permissions, and Prompt Enforcement

**Depends on:** None.

**This stage:** Define the `AutopilotPolicy` schema, defaults, and `chat.setAutopilot` / `chat.setMode` persistence across `packages/protocol` and `apps/daemon`, enforce `Off / Safe / Full` permissions and `review.visual` browser gating in `RunService` and `AgentRegistry`, and update `systemPrompt` and `packages/system-skills` so orchestrators honor `Off` (no unrequested post-task auto-merge), `Code review`, `Visual review`, and `Delivery` (`keep`, `push`, `merge-checkout`, `pr`).

- [x] Complete
  - [x] Add `AutopilotPolicy`, `AutopilotLevel`, `AutopilotReviewPolicy`, `AutopilotDeliveryPolicy`, and `chat.setAutopilot` command to `packages/protocol` (`Chat` and `ChatCreateCommand` support policy while keeping `mode` synchronized).
  - [x] Persist `autopilot_policy` on `chats` via SQLite migration in `apps/daemon/src/db/migrations.ts`, `db/chats.ts`, `domain/chats.ts`, and `commands/chat.ts`.
  - [x] Apply per-chat `Safe` vs `Full` permission resolution in `apps/daemon/src/runs/service.ts` / `driver.ts` / `engine/acp/registry.ts` (prefer provider `auto` preset in `Safe`, fallback to `full` only when unsupported, silent-deny `askApproval` when non-interactive in `Safe`; gate `approveSite` on `policy.review.visual` or `level === 'full'`).
  - [x] Update `apps/daemon/src/runs/prompts.ts`, `apps/daemon/src/runs/autopilot.ts`, and `packages/system-skills/skills/orchestrate/` (`SKILL.md`, `references/autopilot.md`, `references/git.md`, `references/visual-review.md` create) to enforce `Off`, `Code review`, `Visual review`, and `Delivery` rules.
  - [x] Extend protocol and daemon tests covering policy validation, DB round-trip, `Safe`/`Full` permission resolution, browser approval gating, and prompt generation.

**Read**

- `packages/protocol/src/domain.ts` — `Chat`, `ChatMode` definitions
- `packages/protocol/src/commands.ts` — `chatMode`, `chat.setMode`, `delegationRoleProfileSchema`
- `apps/daemon/src/runs/driver.ts` — where agent session permissions and `systemPrompt` are assembled
- `apps/daemon/src/engine/acp/registry.ts` — `permissionPlan` and provider permission presets
- `apps/daemon/src/runs/service.ts` — `modeOf`, `approveSite`, `askApproval`
- `apps/daemon/src/runs/autopilot.ts` — `decideContinue` and turn-end continuation

**Files**

- `packages/protocol/src/domain.ts` — `AutopilotLevel`, `AutopilotPolicy`, `Chat.autopilotPolicy`, default preset helpers
- `packages/protocol/src/commands.ts` — `autopilotPolicySchema`, `chat.create`, `chat.setAutopilot`
- `packages/protocol/src/commands.test.ts` — policy schema and preset derivation tests
- `apps/daemon/src/db/migrations.ts` — migration adding `chats.autopilot_policy`
- `apps/daemon/src/db/chats.ts` — read/write `autopilot_policy`
- `apps/daemon/src/domain/chats.ts` — `createChat`, `setChatMode`, `setChatAutopilot`
- `apps/daemon/src/commands/chat.ts` — `chat.setAutopilot` handler
- `apps/daemon/src/engine/acp/registry.ts` — chat-level permission preset override helper (`auto` vs `full`)
- `apps/daemon/src/runs/service.ts` — `policyOf`, `approveSite`, `askApproval` gating by `Safe`/`Full` and `visual`
- `apps/daemon/src/runs/driver.ts` — pass chat permission override and `AutopilotPolicy` to `systemPrompt`
- `apps/daemon/src/runs/prompts.ts` — encode `Off`, `Review`, and `Delivery` policy instructions in `systemPrompt`
- `packages/system-skills/skills/orchestrate/SKILL.md` — reflect policy-driven review and delivery gates
- `packages/system-skills/skills/orchestrate/references/autopilot.md` — document `Safe` vs `Full`, `Review`, and `Delivery` behavior
- `packages/system-skills/skills/orchestrate/references/git.md` — respect `Delivery` policy (`keep`, `push`, `merge-checkout`, `pr`) instead of unconditionally shipping
- `packages/system-skills/skills/orchestrate/references/visual-review.md` — create: dedicated visual review checklist referencing `DESIGN.md` and `design`/`qa` roles (does not fit in `probes.md` because it guides `Visual review` agents specifically)
- `apps/daemon/test/autopilot.test.ts` — extend with `Safe`/`Full`, `visual` site gating, and prompt/permission tests

**Done when:** Protocol and daemon persist `AutopilotPolicy`, resolve `Safe`/`Full` permissions and `visual` browser approvals correctly, and enforce `Off`/review/delivery rules in prompts and skills with all protocol and daemon autopilot tests passing.
**Verify:** `bun run --filter @clowdy/protocol test && bun test apps/daemon/test/autopilot.test.ts --timeout 20000`
**Commits:** `b2a97439a` feat(daemon): add granular autopilot review and delivery policies (`checked:` `@clowdy/protocol` 422/422, `autopilot.test.ts` + `browser-site-approval.test.ts` + `acp-permission-mode.test.ts` 112/112, `orchestration.test.ts` + `acp-runtime.test.ts` + `runs.test.ts` 104/104, `storage.test.ts` 38/38, daemon & protocol typecheck, biome 20/20; `not checked:` unrelated `acp-registry.test.ts` 5 pre-existing i18n failures)

## Stage 2 — Desktop Two-Zone Split Control, Popover, and Settings

**Depends on:** Stage 1.

**This stage:** Replace the binary `AutopilotToggle` with the two-zone split control (`[Autopilot]` toggle + `[Off/Safe/Full ▾]` popover trigger), build the `AutopilotPopover` with `Off | Safe | Full` presets, `Review` (`Code review`, `Visual review` + `Configure →` to Delegation settings), and git-context-aware `Delivery`, update `NewChatChoices` / `ChatPage` defaults and `FixtureTransport`, and verify UI rendering and interactions.

- [x] Complete
  - [x] Add two-zone split control (`Autopilot` toggle on left, `Off | Safe | Full` status + chevron on right, warning tone for `Full`, green for `Safe`, muted for `Off`) in `AutopilotToggle.tsx` and `AutopilotToggle.module.css`.
  - [x] Create `AutopilotPopover.tsx` (+ CSS module) using `@clowdy/components` (`Popover`, `ToggleButtonGroup`, `Checkbox`, `RadioGroup`, `Switch`, `Button`) with preset switcher (`Off | Safe | Full`), `Review` (`Code review`, `Visual review`, `Configure →` opening Settings → Delegation), and adaptive `Delivery` (`Keep here`, `Push`, `Merge into <branch>`, `Open PR` with `Triage PR`, `Bots only / All comments`, `Auto-reply`, `Merge when ready`).
  - [x] Wire `Composer.tsx`, `chatModeMemory.ts`, `NewChatChoices.tsx`, `ChatPage.tsx`, and `FixtureTransport` to persist and remember `AutopilotPolicy` / `Off | Safe | Full` defaults across existing chats and drafts.
  - [x] Add localization keys in `packages/i18n/messages/desktop/{en,es,ru}.json` (without trailing periods on phrases/single sentences) and build `@clowdy/i18n` / `@clowdy/protocol`.
  - [x] Update and run Vitest suites for `AutopilotToggle`, `Composer`, `ChatPage`, and `FixtureTransport`.

**Read**

- `apps/desktop/src/renderer/features/chats/Composer.tsx` — how `AutopilotToggle`, draft defaults, and `chat.setMode` are wired
- `apps/desktop/src/renderer/features/chats/useSummaryGit.ts` and `RemoteMenu.tsx` — how current branch, main checkout target branch, and remote presence are read
- `apps/desktop/src/renderer/features/settings/NewChatChoices.tsx` and `ChatPage.tsx` — global new-chat Autopilot selector
- `apps/desktop/src/renderer/features/settings/DelegationPage.tsx` — deep-link target for `Configure →`
- `apps/desktop/src/renderer/daemon/fixtureTransport.ts` — in-memory daemon handlers for `chat.create` and `chat.setAutopilot`

**Files**

- `apps/desktop/src/renderer/features/chats/AutopilotToggle.tsx` — two-zone split control and popover trigger
- `apps/desktop/src/renderer/features/chats/AutopilotToggle.module.css` — lightweight filling hover plates and `Off / Safe / Full` colors
- `apps/desktop/src/renderer/features/chats/AutopilotPopover.tsx` — create: popover UI separated from toggle button so `AutopilotToggle` stays compact and testable
- `apps/desktop/src/renderer/features/chats/AutopilotPopover.module.css` — create: tree-connector checkboxes and Delivery radio spacing
- `apps/desktop/src/renderer/features/chats/chatModeMemory.ts` — remember last active policy/level (`Off / Safe / Full`)
- `apps/desktop/src/renderer/features/chats/Composer.tsx` — pass git context (`isGitRepo`, `hasRemote`, `isWorktree`, `targetBranch`), policy state, and `chat.setAutopilot` dispatch
- `apps/desktop/src/renderer/features/settings/NewChatChoices.tsx` — support `Off | Safe | Full` default choice
- `apps/desktop/src/renderer/daemon/fixtureTransport.ts` — handle `chat.setAutopilot` and `autopilotPolicy` in `chat.create`
- `packages/i18n/messages/desktop/en.json` — desktop copy for `Safe`, `Full`, `Review`, `Delivery`, and triage options
- `packages/i18n/messages/desktop/es.json` — Spanish translations
- `packages/i18n/messages/desktop/ru.json` — Russian translations
- `apps/desktop/src/renderer/features/chats/AutopilotToggle.test.tsx` — test two-zone click, `Off / Safe / Full` states, adaptive Delivery options, and policy callbacks
- `apps/desktop/src/renderer/features/chats/Composer.test.tsx` — update existing Autopilot toggle assertions and verify policy persistence
- `apps/desktop/src/renderer/features/settings/ChatPage.test.tsx` — verify `Off / Safe / Full` default selector

**Done when:** Desktop renders the two-zone `Autopilot` split control and adaptive `Review`/`Delivery` popover, syncs policy with daemon/fixture transport and settings, and passes all desktop unit tests and typecheck.
**Verify:** `bun run --filter @clowdy/desktop test -- src/renderer/features/chats/AutopilotToggle.test.tsx src/renderer/features/chats/Composer.test.tsx src/renderer/features/settings/ChatPage.test.tsx && bun run --filter @clowdy/desktop typecheck`
**Commits:** `66f0fc7c9` feat(desktop): add split autopilot toggle and policy popover (`checked:` 9 Vitest suites 298/298, `biome check` 20/20, zero TS errors in Stage 2 files; `not checked:` visual rendering & nested-scroll focus in real Chromium; 2 pre-existing TS errors in `MachinesPage.test.tsx` and `RemoteControlDialogs.tsx`)

## Stage 3 — Chat-Linked PRs Across Threads and Worktrees

**Depends on:** Stage 1 (backend) and Stage 2 (UI integration hooks; PR linking routes can be built right after Stage 1).

**This stage:** Track pull requests at the chat level so PRs opened or pushed by a root chat or any of its descendant `--worktree` threads automatically appear in the parent chat's Changes sidebar and Summary, and provide `clowdy chat pr-link` / `pr-unlink` CLI commands plus `+ Link PR` UI.

- [x] Complete
  - [x] Add `chat_pull_requests` table (`chat_id`, `repo`, `number`, `url`, `branch`, `source_chat_id`, `provider`, `created_at`) in `apps/daemon/src/db/migrations.ts` and `db/chatPullRequests.ts` (create) + `domain/chatPullRequests.ts` (create).
  - [x] Auto-link PRs when `createPullRequest` runs from a chat/thread, when `task location-add --pr-url` runs for a chat/thread, or via explicit `clowdy chat pr-link` / `pr-unlink` tools (`runs/chat-tools.ts`, `commands/chat.ts`, `cli/clowdy.ts`), propagating up `parentChatId` to the root chat.
  - [x] Expose `GET /v1/projects/:id/chats/:chatId/pull-requests` (and `POST` / `DELETE` link endpoints + `chat.pullRequests.changed` feed event + `NativePullRequest` status hydration by `url`/`number`/`branch`) in `apps/daemon/src/http/routes.ts` and `interactive-socket.ts`.
  - [x] Surface linked thread PRs in Desktop (`useSummaryGit.ts`, `ChangesSidebar.tsx`, `BranchPullRequestList.tsx`) with thread/branch label, `+ Link PR` input, and unlink action.
  - [x] Add daemon and desktop tests for child-worktree PR propagation, CLI linking, and sidebar rendering.

**Read**

- `apps/daemon/src/git/createPullRequest.ts` — where PRs are created and returned
- `apps/daemon/src/git/nativePullRequest.ts` — GitHub/GitLab PR summary fetching and caching
- `apps/daemon/src/runs/task-tools.ts` — `location-add` / chat tool conventions
- `apps/daemon/src/http/routes.ts` and `apps/daemon/src/http/interactive-socket.ts` — project git routes and socket allowlist
- `apps/desktop/src/renderer/features/changes/ChangesSidebar.tsx` and `BranchPullRequestList.tsx` — where PR chips are rendered

**Files**

- `packages/protocol/src/domain.ts` — `ChatPullRequestLink`, `ChatPullRequestItem`, `chat.pullRequests.changed` event
- `packages/protocol/src/interactive.ts` — socket/route contracts if needed
- `apps/daemon/src/db/migrations.ts` — `chat_pull_requests` migration
- `apps/daemon/src/db/chatPullRequests.ts` — create: SQLite CRUD for chat PR links (separate entity from `pullRequests.ts` branch cache)
- `apps/daemon/src/domain/chatPullRequests.ts` — create: link propagation to root chat, deduplication, and `NativePullRequest` hydration
- `apps/daemon/src/git/createPullRequest.ts` — auto-record linked PR when chat context is supplied
- `apps/daemon/src/runs/chat-tools.ts` — add `chat_pr_link` / `chat_pr_unlink` tools (`clowdy chat pr-link`)
- `apps/daemon/src/http/routes.ts` — chat PR list/link/unlink routes
- `apps/daemon/src/http/interactive-socket.ts` — allowlist new chat PR routes
- `apps/desktop/src/renderer/daemon/transport.ts` — transport contract methods for chat-linked PRs
- `apps/desktop/src/renderer/daemon/httpTransport.ts` — client methods for chat-linked PRs
- `apps/desktop/src/renderer/daemon/fixtureTransport.ts` — fixture support for linked PRs
- `apps/desktop/src/renderer/features/changes/BranchPullRequestList.tsx` — render linked PRs with source branch/thread tag and unlink button
- `apps/desktop/src/renderer/features/changes/ChangesSidebar.tsx` — show linked thread PRs section and `+ Link PR` action
- `apps/desktop/src/renderer/features/chats/useSummaryGit.ts` — include linked PRs in summary
- `apps/daemon/test/chat-pull-requests.test.ts` — create: daemon test for thread-to-root PR propagation and hydration
- `apps/desktop/src/renderer/features/changes/ChangesRemote.test.tsx` — test rendering linked thread PRs and unlink

**Done when:** A PR created by a child `--worktree` thread (or linked via CLI/UI) automatically appears with live status in the parent chat's Changes sidebar and Summary, verified by daemon and desktop tests.
**Verify:** `bun test apps/daemon/test/chat-pull-requests.test.ts --timeout 20000 && bun run --filter @clowdy/desktop test -- src/renderer/features/changes/ChangesRemote.test.tsx`
**Commits:** `e71064919` feat(chat): link pull requests across threads and worktrees (`checked:` `@clowdy/protocol` 422/422 + typecheck, `chat-pull-requests.test.ts` 6/6, `storage.test.ts` 37/37, `tools.test.ts` 80/80, `cli.test.ts` 49/49, `@clowdy/daemon` typecheck, `ProjectState.test.ts` + `fixtureTransport.test.ts` + `ChangesRemote.test.tsx` 325/325, `requestScheduler.test.ts` 27/27, biome clean; `not checked:` live UI / interactive socket integration against running Electron; 2 pre-existing TS errors in `MachinesPage.test.tsx` and `RemoteControlDialogs.tsx`)

## Stage 4 — Background PR Triage Daemon Loop (`Triage PR`, `Auto-reply`, `Merge when ready`)

**Depends on:** Stage 1, Stage 3.

**This stage:** Implement the dedicated background `PrTriageService` in `apps/daemon` that polls open PRs linked to chats with `delivery.mode === 'pr'` and `triage.enabled === true`, detects new CI failures, merge conflicts, and unread review comments filtered by `bots` vs `all`, wakes the chat with a targeted prompt respecting `autoReply` under a consecutive cycle cap (`5` cycles per PR), and executes `mergeWhenReady` when checks pass and no blockers remain.

- [x] Complete
  - [x] Extend `NativePullRequest` (and GitLab helper if needed) to fetch latest PR review comments / threads with author bot classification (`isBot`) and check failure summaries.
  - [x] Implement `PrTriageService` (`apps/daemon/src/runs/prTriage.ts`, create) with state tracking (`pr_triage_state` table or JSON column on `chat_pull_requests`: `last_fingerprint`, `triage_cycles`, `paused_reason`), 60s background polling timer, and cycle cap (`MAX_TRIAGE_CYCLES = 5`, resets on human chat message or new user commit).
  - [x] Wake eligible chats via `sendMessage` (`from: { kind: 'autopilot' }`) with structured triage delta (failing checks, conflict status, filtered comments, whether `autoReply` is allowed, and whether `mergeWhenReady` is authorized), skipping chats currently running or marked `Blocked`.
  - [x] Handle `mergeWhenReady` execution/confirmation once PR is clean (`MERGEABLE`, passing checks, zero unresolved filtered comments, never merging protected release branches against repo rules) and stop triage for merged/closed PRs.
  - [x] Wire `PrTriageService` lifecycle into `apps/daemon/src/daemon.ts` (start, recover, stop) and add surface indicator in Desktop when triage is paused at cap.
  - [x] Write comprehensive unit/integration tests in `apps/daemon/test/pr-triage.test.ts` using fake GitHub/GitLab provider and fake run engine.

**Read**

- `apps/daemon/src/runs/autopilot.ts` — pattern for `sendMessage` (`from: { kind: 'autopilot' }`), fingerprint deduplication, and `MAX_CONTINUES`
- `apps/daemon/src/git/nativePullRequest.ts` — GraphQL PR queries and `gh` invocation
- `apps/daemon/src/daemon.ts` — background service wiring and clean shutdown
- `apps/daemon/test/autopilot.test.ts` — daemon test harness with fake engine

**Files**

- `apps/daemon/src/db/migrations.ts` — triage tracking columns on `chat_pull_requests` (`triage_cycles`, `triage_fingerprint`, `triage_paused_reason`)
- `apps/daemon/src/git/nativePullRequest.ts` — `readPullRequestTriageDetails` (checks, mergeable, review comments with bot vs human detection)
- `apps/daemon/src/runs/prTriage.ts` — create: dedicated polling, diffing, cycle cap, and wake service
- `apps/daemon/src/daemon.ts` — start/stop `PrTriageService`
- `apps/daemon/test/pr-triage.test.ts` — create: test CI failure wake, conflict wake, `bots` vs `all` comment filter, `autoReply` prompt flag, `MAX_TRIAGE_CYCLES` pause, and `mergeWhenReady`

**Done when:** Background PR triage polls open chat-linked PRs, wakes chats for CI/conflicts/filtered comments under the 5-cycle cap, supports `autoReply` and `mergeWhenReady`, and passes `pr-triage.test.ts` and daemon typecheck.
**Verify:** `bun test apps/daemon/test/pr-triage.test.ts --timeout 20000 && bun run --filter @clowdy/daemon typecheck`
**Commits:** `feat(daemon): add background PR triage service` (`checked:` `pr-triage.test.ts` 10/10, `autopilot.test.ts` 49/49, `git-pull-request.test.ts` 91/91, `ChangesRemote.test.tsx` 175/175, `@clowdy/daemon` typecheck, biome 15/15; `not checked:` live `gh` / `glab` polling against external GitHub/GitLab APIs and full monorepo test run across unrelated MCP/browser diffs)
