# The run system prompt and where memory could be injected

## Where it is built

`systemPrompt(...)` in `apps/daemon/src/runs/prompts.ts` returns one string joined by newlines:

1. Framing: `Clowdy is a desktop app...` (not for a worker), then `INTRO` (`You are the orchestrator of a Clowdy chat. Follow clowdy:orchestrate.`) or `workerIntro(chat.worker)` for a workflow worker.
2. Behavior lines (start work, follow project workflow skills, recaps for roots only).
3. `threadIntro(chat.parent, ...)` for a thread (who started it, report rules, tell-parent command).
4. `autopilotPolicyLines(...)` for roots only; a thread gets two policy lines when it has a policy.
5. `projectFacts(project, cwd, worktreeOf)`: `Space: <name>, ... task keys CLW-<n>` plus folders. This is the natural neighbor of a "Memory" block.
6. rtk hint, `terminalsDir` hint, `workspaceFacts` (worktree), then `TASKS`, `CHAT_MENTIONS`, `threadsPrompt` (the last three skipped for a worker; `CHAT_MENTIONS` and threads for any chat).

`RunDriver.surroundings` in `apps/daemon/src/runs/driver.ts` (lines around 792 to 880) concatenates that with extras: disabled-workflow and sub-agent notes, delegated role `instructions`, denied tools, the role catalog (JSON, only when `run.chatId`), `skillPrompt(systemSkillsDir, isThread)` (a list of system skills with their descriptions, "its text is not inlined"), and `computerUsePrompt`. Skipped for a worker: `skillPrompt`. All separated by blank lines. This is the single place where per-space or per-user text could be added for every provider, as one more array element, with the same `.filter(Boolean)`.

Role differences already handled there: orchestrator (no parent, no worker), thread (`chat.parent`), workflow worker (`chat.worker`, own short frame; "A worker's frame is all it is told"). `workerIntro` changes bump `WORKER_PROTOCOL_VERSION` (`workflows/key.ts`) because every workflow replay key folds in the frame. A memory block for workers would change that frame for replays, so it should be left out of `workerIntro` or the version bump accepted. The requirement says workers "may read", which can be satisfied by the read command instead of the prompt block.

## When it is rebuilt

`surroundings` runs at each turn launch (`driver.ts` around line 1026, `this.surroundings(run, work, ownChat, promptChat(store, ownChat), gitDir)`) and for forks (line ~927). So a text computed at that moment, such as an index read from the backend, is fresh each turn, with these caveats:

- The daemon would need a backend read in the turn start path (async; `surroundings` is synchronous today, called in an async method but built from sync reads). Pattern to copy: `spaceBranchPrefix` (async) versus `cachedSpaceBranchPrefix` (sync cache for transaction-bound code) in `backend/worker/settings.ts`: a failure must not fail the turn, so use a cache and keep the last good index.
- How the string reaches the provider (`apps/daemon/src/engine/acp/v1.ts`, `v2.ts`, `session.ts`, `conversation.ts`): (a) `systemPrompt: { mode: 'append' }` in `session/new` and `session/resume` when the agent advertises `capabilities.systemPrompt` (Claude, Codex adapters per the notes in `catalog.ts`, not verified per agent); (b) `_meta` for agents that take it there (`systemPromptMeta`, Antigravity); (c) an environment file (`systemPromptEnv`, OpenCode); (d) for agents with none of these, `prefaceOf` in `conversation.ts` prepends it to the first message as a `clowdy:system-instruction` tag only when the session is not resumed (or `refreshSystemPrompt` is set, which today only the forked-thread assignment sets). For (d) a resumed session never sees an updated index. This is the one provider-independence gap: after the first turn, memory changed by another chat or machine reaches such an agent only if it asks.
- Resume refresh: when `session/resume` fails, the agent starts a new session and is given a conversation record (`host.record()`). Idle context refresh (`messages.ts` `shouldRefreshContext`, recent commit `97e71cc24` enabled it by default) starts a fresh provider session with a handoff record, so a fresh system prompt then also takes effect.
- Prompt caching: Claude and others cache the system prompt prefix. A prompt that differs each turn (index changed) invalidates the cache for that session from the point of the change on. A stable index (sorted, with no timestamps) is cheap; an index that changes whenever any note is written anywhere will cause one cache miss per change, not per turn. There is no measured number here; there is also no existing feature that changes the prompt per turn except the dynamic notes (`PROMOTED_SESSION_PREFIX` and `MOVED_SESSION_PREFIX` appends, `driver.ts` lines ~1093 to 1099).

## Size

There is no prompt size budget in the code. The prompt is only trimmed in pieces (`clip` in `tool-kit.ts`, 500-character titles). Claude Code truncates the `MEMORY.md` it loads (about 200 lines, from memory, not checked here); a Clowdy index would need its own cap and a rule for what to cut (the daemon, not the agent, should truncate, and say how many entries it dropped). Backend limits to keep consistent: `MAX_JSON_BODY` 256 KB, task comment and text `MAX_TEXT` 100000 characters (`tasks.ts`), `MAX_LIST` 100.

## Instructions text

Agent behavior (when to save, how to name, how to keep the index current, never store secrets) cannot be only a line in the system prompt. The established pattern is a short pointer line plus a system skill loaded on demand (`packages/system-skills`, `skillPrompt`, skills `orchestrate`, `thread`, `workflows`, `servers`, `computer-use`) and `computerUsePrompt` as a conditional pointer. The skill folder is copied by hash (`apps/daemon/src/skills/materialize.ts`) and is part of the OTA bundle; new skill text ships with the app, not with the backend. `packages/system-skills/README.md` lists "Tools and commands the skills may name": a new command must be added there ("Nothing else may appear in a skill").

Tests near this code (not read in detail): `apps/daemon/test/tools.test.ts`, `cli.test.ts`; the daemon harness (`startHarness`, `ScriptEngine` in `apps/daemon/test/helpers.ts`) can inspect what a scripted session was opened with.
