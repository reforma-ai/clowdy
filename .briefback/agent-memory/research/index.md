# Agent memory: research index

Source baseline: branch `kachurun/branch-history-changes-view`, HEAD `97e71cc24`, 2026-12-20. Source-level reading only; nothing was run, edited or committed besides these notes.

## Question and scope

Add a provider-independent agent memory to Clowdy, modelled on Claude Code's auto-memory: one markdown note per fact (name, description, type user/feedback/project/reference) plus an index loaded into every new session; agents read full notes on demand and keep the index current. Settled by the user: personal memory (all projects) and per-Space memory (all worktrees and folders of a Space); only a chat's main agent writes, threads and workflow workers may read; the app gets a Memory section with an on/off switch and note CRUD; providers' own memory toggles stay off; no import from Claude Code; personal memory and the memory of synced Spaces must follow the user across machines and live in the cloud backend.

## Summary

- Every Space is already a backend Space. A "local" Space is a Space on the private local backend (SQLite, started by Electron main); a "synced" one is on `activeRemote` (Clowdy Cloud on PostgreSQL, or one self-hosted backend). The daemon reaches a project's Space through `project_links` and the machine's worker credential (`BackendTaskClient`), the app through main's client credential. Space memory should therefore be backend rows next to tasks, reached by the same paths; local-only Spaces get local memory with no extra code. Sync of a Space is a client-side copy (`migrateSpaceToBackend`) that must learn to copy memory. See [spaces-and-backends](spaces-and-backends.md).
- Identity is per backend: the local user and the Cloud user are unrelated ids, a daemon can hold memberships on several backends, and the app has one "active remote". The only per-user cloud data today is `scoped_settings` (strict schema, revision compare-and-set), which the app barely writes. A worker already can act as the chat's owner on a Space (`x-clowdy-chat-owner`), which is the identity personal memory needs. Where personal memory lives when the user has several backends or none is the main open design choice; four shapes are compared. See [identity-and-personal-scope](identity-and-personal-scope.md).
- `clowdy <group> <command>` is not a table: any daemon `ToolDefinition` with `cli` set becomes a command named from the tool name (`memory_write` is `clowdy memory write`), bound to the run in closures built by `toolsFor`. Role gating is simply not registering the write tool for chats with a parent or a workflow worker. Native sub-agents share the orchestrator's token and cannot be told apart. Codex's sandbox blocks loopback (`EPERM`) under its default presets. See [cli-and-tools](cli-and-tools.md).
- The system prompt is built per turn in `RunDriver.surroundings` from `systemPrompt(...)` plus extras, with distinct frames for orchestrator, thread and worker. An index block fits beside `projectFacts`. It reaches a provider as the ACP system prompt, `_meta`, an env file, or (for agents with none) a first-message preface that is never refreshed on a resumed session. No size budget exists; the index needs its own cap. Prompt caching suffers one miss per index change. See [prompt-injection](prompt-injection.md).
- Settings is a modal with a `PAGES` list in `SettingsWindow.tsx`; a Memory page is one entry plus an id in `UiStore`, i18n strings and a list/editor built from the shared List components and `MarkdownEditor`. Switch scope (per machine in `app_settings`, or user/Space scope in backend settings) is open. The UI reaches backend data through `backends.request`; no push exists, so poll like `BackendTaskSource`. See [settings-ui](settings-ui.md).
- Task comments, AI members and scoped settings are the closest storage analogues; per-note revision with `expectedRevision`, actor provenance, Space access checks and the Postgres twin schema are the reusable parts. See [reusable-storage](reusable-storage.md).
- Constraints and how to test later: [constraints-and-verification](constraints-and-verification.md).

## Topic pages

- [spaces-and-backends](spaces-and-backends.md): local vs synced Spaces, storage, daemon and desktop routes, consequences.
- [identity-and-personal-scope](identity-and-personal-scope.md): accounts, per-user cloud data, chat owner, options for personal memory.
- [cli-and-tools](cli-and-tools.md): how `clowdy ...` commands exist, role gating, backend client, sandbox limits.
- [prompt-injection](prompt-injection.md): `systemPrompt`, per-role frames, per-turn rebuild, provider delivery, caching, size, instructions via a system skill.
- [settings-ui](settings-ui.md): settings window structure, where settings are stored, UI data path.
- [reusable-storage](reusable-storage.md): existing note-like data and storage patterns.
- [constraints-and-verification](constraints-and-verification.md): constraints and test routes.

## Key files

- Backend: `apps/daemon/src/backend/{server,tasks,taskSchema,store,settings,sqlite}.ts`, `apps/daemon/src/backend/postgres/{schema,sqliteSchema}.ts`, `apps/daemon/src/backend/README.md`, `packages/protocol/src/{backend,backendSettings}.ts`.
- Daemon worker side: `apps/daemon/src/backend/client.ts` (`BackendTaskClient`, `backendLinkOf`), `backend/worker/{store,settings,spaceEnsure}.ts`, `apps/daemon/src/actor.ts`.
- Tools and CLI: `apps/daemon/src/runs/{tools,tool-kit,backend-task-tools,task-tools,chat-tools,worker-tools}.ts`, `apps/daemon/src/engine/acp/{bridge,env}.ts`, `apps/daemon/src/cli/{clowdy,args,shim}.ts`, `packages/protocol/src/commands.ts` (`DELEGATION_TOOL_CATEGORIES`).
- Prompt: `apps/daemon/src/runs/{prompts,driver,messages}.ts`, `apps/daemon/src/engine/acp/{v1,v2,conversation,session}.ts`, `packages/system-skills/`.
- Desktop and app: `apps/desktop/src/main/backends/{service,localBackend,signIn}.ts`, `packages/app/src/bridge/backends.ts`, `packages/app/src/features/backends/{backendsStore,backendActions,SpaceBackendSection,taskSource,fixtureBackends}.ts(x)`, `packages/app/src/features/settings/{SettingsWindow,SettingsDaemonScope}.tsx`, `packages/app/src/stores/UiStore.ts`, `packages/components/src/MarkdownEditor`.
- Related plans: [original Space migration plan](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/canonical-spaces/plan.md), `.briefback/distributed-backend/{plan.md,research/}`, [Cloud PostgreSQL delivery plan](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/cloud-postgres/plan.md).

## Open questions (they change design or scope)

1. Home of personal memory with several backends or none (the four options in identity-and-personal-scope: user scope per backend, active remote only, Personal Space, local only) and what happens at sign-in, sign-out and for a machine that is not paired with the home backend.
2. Scope of the on/off switch: per machine (`app_settings`), per user (new `backendSettingsSchema` key, needs a desktop writer that does not exist), or per Space; and whether an off switch also hides existing notes from agents.
3. Who keeps the index current: the agent (as in Claude Code) or the backend derived from the notes. Affects conflicts, size cap and prompt stability.
4. Unlinked projects (legacy, or local backend unavailable): no memory, or a local fallback.
5. Behavior of workers: prompt block versus read-only tool only (a prompt block touches the worker frame, which folds into workflow replay keys via `WORKER_PROTOCOL_VERSION`).
6. How a memory write by a native sub-agent inside an orchestrator session is treated (indistinguishable from the orchestrator).
7. Which Space the global Memory page shows, or whether Space memory lives in each Space's own settings page.
8. Compatibility with older Cloud backends and OTA-updated clients (graceful off state when the routes are absent).
9. Retention and size caps (notes per Space, note size, index lines) and secret handling (agents may be tempted to store credentials; the notes would be on a shared backend, readable by Space members; personal memory visible only to its owner).

## Assumptions and limits

- Not run: the app, a backend, any provider session, any test. All behavior is read from source.
- Not read in full: `server.ts` (2000 lines; routes and 'write' flag semantics only sampled), `service.ts` of desktop backends, `RootStore.ts`, the provider specs for `capabilities.systemPrompt` of each agent, Windows shim, the web app (`apps/web`) beyond its role, `.briefback` plans other than the ones listed. The canonical-spaces plan marks stages done that the git history partly reverted (startup migration removed in `ac1698951`); trust the code over the plan.
- Whether Claude's and Codex's ACP adapters honor `systemPrompt` on `session/resume` was not confirmed; the claim that resumed sessions see an updated prompt is unverified per provider.
- Claims about Claude Code's own memory limits (about 200 lines of `MEMORY.md`) come from general knowledge, not this repo.
- No behavior of Google/GitHub sign-in linking accounts across backends was found; if such a link exists elsewhere (web admin code under `apps/web`), the identity options could change.
