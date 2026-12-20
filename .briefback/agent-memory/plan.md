# Agent memory

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Clowdy keeps its own memory for every agent, independent of the provider: notes about the user that follow them across projects and machines, and notes per Space shared by everything that works in it.
**Approach:** Notes are rows on the collaboration backend, beside tasks: Space notes on the Space's own backend (local Spaces keep them locally, synced Spaces in the cloud), personal notes on the user's personal home backend (the active remote when signed in, the local backend otherwise). The daemon reads both indexes at the start of each turn and puts them in the system prompt; the chat's main agent writes through `clowdy memory`; the app shows and edits the notes in a Memory section of Settings.
**Tasks:** `CLO-810`
**Research:** `.briefback/agent-memory/research/index.md`

**Decisions**

- Two levels: personal (about the user, every project) and Space (one per Space, shared by all its folders and worktrees). Settled with the user 2026-12-20.
- Note format follows Claude Code's auto-memory: `name` (kebab-case slug, unique per scope), one-line `description`, `type` one of `user | feedback | project | reference`, markdown `body`. No `MEMORY.md` file: the index is derived from the notes (name, type, description), so there is nothing for agents to keep in sync and nothing to conflict on across machines.
- Storage is the backend of the scope: Space notes on the Space's backend (reached like tasks, through `project_links`), personal notes on the personal home backend. Personal home = the active remote when the user is signed in to it, otherwise the local backend. The first time the home becomes a remote, the app moves the local personal notes there (names already on the remote are kept as they are there) and deletes the moved local copies. Settled with the user 2026-12-20.
- Personal notes follow the chat's owner. A member's chat reads them on the member's own backend. The machine owner's chat reads them on the home the app named, or, on a daemon no app tells the home (a remote or enrolled machine) or one not paired with it, on the backend of the run's Space, which takes the machine's owner. Settled with the user 2026-12-20.
- Only a chat's main agent writes (root chats: no parent, not a workflow worker). Threads read: they get the index in their prompt and the read commands. Workflow workers get neither, so the worker frame and its replay keys do not change. Provider-native sub-agents share the main agent's shell and can write; accepted, since they act for it.
- One switch turns all memory on or off (settled with the user). It is stored per daemon in `app_settings` (key `memory`), on by default, set by the app like the delegation settings. Off: no index in the prompt, no memory commands; notes stay stored. Revisit if the user wants the switch to follow them across machines.
- Providers' own memory toggles stay, off by default (already so). No import from Claude Code.
- Limits: name at most 64 characters, description 200, body 20000; 200 notes per scope. The prompt index is capped at 150 lines per scope; the daemon cuts the rest and says how many are left out and how to list them.
- A project without a backend link has no Space memory; personal memory still works when its home is reachable. A backend without the memory routes (older Cloud) means memory is unavailable: the prompt says nothing about it, the app shows the Space without a count.
- Agent rules (what to save, what never to save such as secrets, update instead of duplicate, verify a note before relying on it) live in a new system skill `clowdy:memory`; the prompt holds a short pointer plus the indexes.
- Settings: one Memory page with the switch on top, then a list: "About you" (personal) and every Space with its note count; choosing one opens it as a sub-page of the settings stack with its notes, where notes are created, read, edited and deleted. Settled with the user 2026-12-20.

**Reuse:** `TaskService` access and actor model (`apps/daemon/src/backend/tasks.ts`: `actorOf`, `assertSpaceWritable`), `store.spaceFor` (`apps/daemon/src/backend/store.ts`), `BackendTaskClient` and `backendLinkOf` (`apps/daemon/src/backend/client.ts`), `defineTool` (`apps/daemon/src/runs/tool-kit.ts`), `linkedTaskTools` pattern (`apps/daemon/src/runs/tools.ts`), `backends.request` (`packages/app/src/features/backends/backendsStore.ts`), `migrateSpaceToBackend` and `pairThisComputer` (`packages/app/src/features/backends/backendActions.ts`), `SettingsLayout` stack, `@clowdy/components/List`, `@clowdy/components/MarkdownEditor`.

## Out of scope

- Import from Claude Code or Codex memory.
- A memory file view in the repository or in the daemon data folder.
- Notes in the web app's own admin; the web app gets the Memory page only if it falls out of Stage 4 for free.
- Automatic recall of notes by relevance (Claude Code's background recall); the index plus `clowdy memory read` is the whole read path.
- Syncing the on/off switch across machines.

## Contract (shared by Stages 1 to 4)

Protocol types in `packages/protocol/src/backend.ts`:

- `MemoryNoteType = 'user' | 'feedback' | 'project' | 'reference'`
- `MemoryNoteSummary { id, name, description, type, revision, author: actor as task comments, createdAt, updatedAt }`
- `MemoryNote = MemoryNoteSummary & { body }`
- `MemoryNoteInput { name, description, type, body }`

Routes, the same shape for both scopes, prefix `P` = `/v1/spaces/:space/memory` (Space) or `/v1/memory` (personal):

- `GET P` → `{ notes: MemoryNoteSummary[] }` sorted by type then name
- `GET P/:id` → `MemoryNote`
- `POST P` body `MemoryNoteInput` → `MemoryNote` (409 `conflict` on a name already used in the scope)
- `PATCH P/:id` body `Partial<MemoryNoteInput> & { expectedRevision?: number }` → `MemoryNote` (409 on stale revision or taken name)
- `DELETE P/:id` → `{ ok: true }`
- `POST P/import` body `{ notes: MemoryNoteInput[] }` → `{ imported: number, skipped: string[] }` (names already present are skipped)
- `GET /v1/memory/summary` → `{ personal: number, spaces: Array<{ spaceId, count }> }` for the Spaces the caller can see on that backend

The contract is committed in `packages/protocol/src/backend.ts` (`MEMORY_NOTE_TYPES`, `MEMORY_LIMITS`, `MEMORY_NAME_PATTERN`, `MemoryNote*`, `MemorySettings`, `BackendMemoryRoutes`), with the daemon command `settings.setMemory { enabled?, personalBackendId? }` in `packages/protocol/src/commands.ts` and the snapshot field `RootSnapshot.memory` in `packages/protocol/src/events.ts`. Change it only through the coordinating chat.

Personal scope owner: a client principal is its own user; a worker is the chat owner from `x-clowdy-chat-owner` when the backend accepts it (as `actorOf` does for tasks), otherwise the machine's `ownerUserId`. Space scope: read by anyone with access to the Space, write by members who can write it (`assertSpaceWritable`), workers as `agent` actors.

## Stage 1 — Notes on the backend

**Depends on:** None.
**Tasks:** `CLO-811`

**This stage:** Adds the storage and the routes of the Contract to the collaboration backend, for SQLite and PostgreSQL alike, so the daemon, the app and the Sync copy all have one store to talk to. Notes go with their Space (deleted with it, kept when it is archived, writes refused in an archived Space like task writes) and with their user. Nothing calls it yet besides tests.

- [x] Complete
  - [x] Table `memory_notes (id, scope, subjectId, name, description, type, body, revision, author, createdAt, updatedAt)`, unique `(scope, subjectId, name)`, in the SQLite schema with a version bump and in the Postgres twin
  - [x] Routes of the Contract with access checks, limits, 409 conflicts, import and summary
  - [x] Cascade on Space and user deletion: dropped, the backend never deletes Spaces or accounts (archive and disable only); the README says a future deletion path must remove the subject's notes
  - [x] Backend README documents the routes and the table

**Read**

- `.briefback/agent-memory/research/reusable-storage.md` — the patterns to copy and the limits
- `.briefback/agent-memory/research/identity-and-personal-scope.md` — principals, chat owner
- `apps/daemon/src/backend/taskSchema.ts`, `tasks.ts` (`actorOf`, `comment`, delete helpers) — schema and service idioms
- `apps/daemon/src/backend/settings.ts` — user scope by principal kind
- `apps/daemon/test/backend-tasks.test.ts`, `backend-settings.test.ts` — test harness to copy

**Files**

- `packages/protocol/src/backend.ts` — the Contract types and route constants
- `apps/daemon/src/backend/memory.ts` — create: `MemoryService`; cannot live in `tasks.ts`, which owns only the task domain
- `apps/daemon/src/backend/sqlite.ts` — `SCHEMA_VERSION` bump and migration
- `apps/daemon/src/backend/postgres/schema.ts`, `postgres/sqliteSchema.ts` — twin table
- `apps/daemon/src/backend/server.ts` — route table entries
- `apps/daemon/src/backend/store.ts` — cascade on Space and user deletion
- `apps/daemon/src/backend/README.md` — routes and table
- `apps/daemon/test/backend-memory.test.ts` — create

**Done when:** a test backend stores, lists, edits, conflicts, imports and deletes notes in both scopes for client and worker principals, refuses writes it must refuse, and the Postgres catalog snapshot matches.
**Verify:** `bun test apps/daemon/test/backend-memory.test.ts apps/daemon/test/backend-postgres-import.test.ts --timeout 20000` from `apps/daemon` (the Postgres part needs a disposable PostgreSQL; say so when skipped)
**Commits:**
- `df26ff006` feat(backend): store agent memory notes per user and per space. checked: backend-memory, backend-postgres-import, backend-upgrade, backend-tasks, backend-tasks-runtime, backend-chat-visibility, backend-settings, backend-space-archive, backend-store-runtime: 118 pass, 0 fail (SQLite and a throwaway PostgreSQL); Biome clean. not checked: daemon typecheck (one error in test/context.test.ts from parallel work, unrelated).

## Stage 2 — Agents read and write memory

**Depends on:** Stage 1.
**Tasks:** `CLO-812`

**This stage:** Makes memory reach every provider: the daemon fetches the personal and Space indexes at each turn start and adds a memory block beside the Space facts of the system prompt, and registers `clowdy memory list|read|write|delete` (MCP for agents whose task door is MCP). Writes are registered only for root chats; threads get read only, workflow workers nothing. The switch and the personal home backend are a daemon setting the app sets; a failed backend read keeps the last good index and never fails a turn.

- [x] Complete
  - [x] Daemon setting `memory { enabled, personalBackendId }` with a command to read and set it
  - [x] Memory client for both scopes over the worker memberships
  - [x] Tools `memory_list`, `memory_read`, `memory_write` (create or update by name, `--scope personal|space`, body from stdin), `memory_delete`, gated by role and by the switch
  - [x] Prompt memory block with the capped indexes, for orchestrators and threads
  - [x] System skill `clowdy:memory` with the agent rules; skills README lists the commands

**Read**

- `.briefback/agent-memory/research/cli-and-tools.md` — how a tool becomes a command, gating, sandbox limits
- `.briefback/agent-memory/research/prompt-injection.md` — `surroundings`, per-turn rebuild, caching, size
- `apps/daemon/src/runs/backend-task-tools.ts`, `tools.ts` (`allTools`, `linkedTaskTools`) — the tool pattern
- `apps/daemon/src/backend/worker/settings.ts` — async read with a cache that never fails a run
- `packages/system-skills/README.md` — skill rules and the command list

**Files**

- `apps/daemon/src/db/appSettings.ts` — `readMemorySettings`, `writeMemorySettings`
- `packages/protocol/src/commands.ts`, `apps/daemon/src/commands/index.ts` — `settings.getMemory`, `settings.setMemory`
- `apps/daemon/src/backend/client.ts` — memory client for a Space link and for the personal membership
- `apps/daemon/src/runs/memory-tools.ts` — create: the memory tools; cannot live in `backend-task-tools.ts`, which is the task domain
- `apps/daemon/src/runs/tools.ts` — `allTools`: register by role and switch
- `apps/daemon/src/runs/prompts.ts` — `memoryPrompt`
- `apps/daemon/src/runs/driver.ts` — `surroundings`: fetch the indexes with a cached fallback
- `apps/daemon/src/cli/clowdy.ts` — `EXAMPLES` for the new commands
- `packages/system-skills/skills/memory/SKILL.md` — create
- `packages/system-skills/README.md` — command list
- `apps/daemon/test/memory-tools.test.ts` — create; plus the examples check in `apps/daemon/test/cli.test.ts`

**Done when:** in harness tests a root chat writes a note that the next turn's prompt lists, a thread can read but gets "Unknown tool" on write, a worker sees no memory, the switch off removes both, and a backend outage leaves the last index and the turn runs.
**Verify:** `bun test apps/daemon/test/memory-tools.test.ts apps/daemon/test/cli.test.ts apps/daemon/test/tools.test.ts --timeout 20000` from `apps/daemon`
**Commits:**
- `05ca46682` feat(daemon): give every agent run Clowdy memory. checked: memory-tools 10 pass against the real backend (root writes and next prompt lists it, thread read-only and Unknown tool on write, worker nothing, switch off, unlinked project personal only, backend down keeps last index, slow backend cut at 1.5 s); tools.test pass; cli.test 50/51 (the post-commit sync timeout is unrelated); skills validator and Biome clean. not checked: skills-vocabulary (2 failures on `git post-commit`) and orchestration root prompt length (3647 > 3150) fail, both untouched by this change; daemon typecheck error in test/context.test.ts:185 unrelated; `apps/daemon/AGENTS.md` not yet updated (Stage 5).

## Stage 3 — Personal home and Sync carry the notes

**Depends on:** Stage 1 (Stage 2 for the daemon command).
**Tasks:** `CLO-813`

**This stage:** Connects the app to the daemon setting and the backends: the app tells each daemon it drives whether memory is on and which backend is the personal home (active remote when signed in and connected, local otherwise), pairing this computer with that backend when needed. The first time the home becomes a remote, local personal notes move there. Syncing a Space to another backend copies its notes, as it copies tasks.

- [x] Complete
  - [x] Delivery of the memory setting on start and when sign-in or the active remote changes
  - [x] One-time move of local personal notes to the remote home
  - [x] `migrateSpaceToBackend` and the create-with-sync path copy Space notes

**Read**

- `.briefback/agent-memory/research/spaces-and-backends.md` — Sync copy and the two doors
- `packages/app/src/features/chats/branchPrefix.ts` and its `connect` call in `packages/app/src/stores/RootStore.ts` — delivery pattern
- `packages/app/src/features/backends/backendsStore.ts` (`activeRemote`) — home choice

**Files**

- `packages/app/src/features/memory/memoryDelivery.ts` — create: the delivery and the one-time move; cannot join `branchPrefix.ts`, which is a chat preference
- `packages/app/src/stores/RootStore.ts` — connect the delivery
- `packages/app/src/features/backends/backendActions.ts` — `migrateSpaceToBackend` copies notes
- `packages/app/src/shell/AddProjectForm.tsx` — sync at creation copies notes if it uses its own copy path
- `packages/app/src/features/backends/fixtureBackends.ts` — memory routes in the fixture
- `packages/app/src/features/backends/backendActions.test.ts` — copy test

**Done when:** app tests show the daemon told the right home on sign-in and sign-out, local personal notes moved once, and a synced Space arriving with its notes.
**Verify:** `bun run --cwd packages/app test -- backendActions memoryDelivery`
**Commits:**
- `847d15612` feat(app): keep personal memory with the user and carry notes on sync. checked: app Vitest over memory, backendActions, spaceSync, RootStore, fixtureTransport (part of 187 passing); typecheck and Biome clean. not checked: only the daemon this window runs is told the home (enrolled and remote machines are not); `taskSource.test.ts` has one failure unrelated to this change.

## Stage 4 — Memory in Settings

**Depends on:** Stage 1 (Stage 3 for the fixture routes and the switch delivery).
**Tasks:** `CLO-814`

**This stage:** Gives the user a Memory page: the one switch on top, then a list with "About you" and every Space with its note count; choosing one opens its notes on the settings stack, where the user creates, reads, edits and deletes notes with the shared Markdown editor and sees who wrote each one. Writes use the revision so an agent's concurrent edit is not overwritten silently.

- [x] Complete
  - [x] Page in the Agents group with the switch and the list with counts
  - [x] Sub-page with the notes of one scope, an editor, create and delete
  - [x] Strings in en, es, ru

**Read**

- `.briefback/agent-memory/research/settings-ui.md` — page structure, stack, data path
- `packages/app/src/features/settings/skills/` — closest list plus editor page
- `packages/components/AGENTS.md` — component rules
- `DESIGN.md` — visual language

**Files**

- `packages/app/src/features/settings/SettingsWindow.tsx` — `PAGES` entry
- `packages/app/src/stores/UiStore.ts` — `SETTINGS_PAGES` id
- `packages/app/src/features/settings/memory/` — create: `MemoryPage.tsx`, `MemoryNotes.tsx`, `memoryStore.ts` and tests; a new page has its own folder like `skills/`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — strings

**Done when:** in Vitest with the fixture backend the user switches memory off and on, sees counts, opens a Space, creates, edits and deletes a note, and sees a conflict message when the note changed meanwhile.
**Verify:** `bun run --cwd packages/app test -- settings/memory` and `bun run --cwd packages/app typecheck`
**Commits:**
- `1b475e91f` feat(app): add the memory page to settings. checked: MemoryPage and SettingsWindow Vitest (part of 187 passing), typecheck, Biome. not checked: the page in the running app (visual review off): layout, note rows, two-level stack, Markdown editor in the settings pane.

## Stage 5 — Docs and the combined check

**Depends on:** Stages 1 to 4.
**Tasks:** `CLO-815`

**This stage:** Records the feature for users and runs the checks of the combined change once: the CHANGELOG entry (awaiting integration), the README feature overview, and the affected build, lint, typecheck and tests. A live check with real Claude and Codex runs on a throwaway daemon is listed for the user, since it needs their accounts.

- [x] Complete
  - [x] CHANGELOG and README
  - [x] Combined affected check

**Read**

- `AGENTS.md` — CHANGELOG and README rules
- `.briefback/agent-memory/research/constraints-and-verification.md` — what tests cannot show

**Files**

- `CHANGELOG.md`, `README.md`

**Done when:** the affected check passes and the docs describe memory as awaiting integration.
**Verify:** `bunx turbo run build lint typecheck test --affected --concurrency=1`
**Commits:**
- `58785ee67`, `e8eb86880` docs: CHANGELOG, README (shared memory section, provider switching), daemon AGENTS.md.
- Later fixes: review fixes `c2de75d44`, `637a54c64`, `aeed4dd66`, `943f937ab`; chat stream rows `b0d375a0e`, `b85d416c7`; settings redo `94280fbc9`, `6ca2d8037`; tests `702b0001b`, `6e68e4d95`.
- Combined check: `bunx turbo run build lint typecheck test --affected --concurrency=1 --continue` (exit 1). Build and lint pass. Every failure compared with a detached checkout of c495ae5f3 (before memory): app 34/34 identical, daemon 25 of 27 failing files identical except skills-api (memory skill missing from the expected list, fixed in 6e68e4d95) and SettingsDialog (Memory page added to the expected list in 702b0001b; still fails on Computer Use, pre-existing); workflow-workers' one failure is pre-existing; daemon typecheck error in test/context.test.ts:185 pre-existing. Components (2) and desktop (6) failures are in packages memory does not touch. not checked: worktree-removal against the baseline (git worktree tests, unrelated); real Claude and Codex runs; Windows.
