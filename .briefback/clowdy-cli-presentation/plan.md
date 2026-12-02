# Clowdy CLI activity

**Goal:** Show session CLI activity as concise, trustworthy chat lines.

**Approach:** Recognize only shell calls whose executable and syntax are unambiguous. Use the actual completed result to describe the operation; keep the existing shell display for errors, unsupported input, and incomplete or unrecognized results. Preserve task links and expose meaningful results when needed.

**Decisions**

- Cover the current task, thread, chat, workflow, conditional worktree and git attribution commands
- Do not execute commands or read files to interpret activity
- Keep redirects, pipelines, compound commands and ambiguous quoting in the shell display
- The parent integrates, verifies and commits the shared checkout

## Stage 1 — Stream activity

**Depends on:** None.

- [x] Complete
  - [x] Recognize supported provider command inputs conservatively
  - [x] Present supported operations with an accurate result and useful identifiers
  - [x] Preserve errors, meaningful results, task links and stream grouping
  - [x] Run focused behavior checks and lint, then review

**Files:** `apps/desktop/src/renderer/stream/` rendering and tests.

**Done when:** Current CLI operations have useful compact presentations with safe fallback and focused tests pass.

**Verify:** `bunx vitest run src/renderer/stream/ToolCard.test.tsx src/renderer/stream/clowdyActivity.test.ts` and Biome on the changed stream files from `apps/desktop`; the parent runs the integrated gate and provider checks.

**Commits:** `7e099f3d` — compact Clowdy command activity; `03d9fd51` — separate formatters and correct task and thread presentation. Checked: 102 focused tests, desktop typecheck and scoped Biome passed; integrated affected gate 19/19, exit 0; real stream fixture at two widths checked task read, thread heredocs, errors and Codex wrapping. Real Claude, Cursor and Codex calls were observed on a scratch daemon before the final refactor, with corresponding shapes covered by tests. Not checked: packaged app, Windows, physical pointer, or live providers after final refactor.

**Limits:** Compound or ambiguous shell expressions fall back to the shell view; safely recognized heredocs and file-backed calls have Clowdy activity rows. Errors and exceptional details remain accessible. Existing 14px icons are used by group.
