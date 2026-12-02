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

- [ ] Complete
  - [x] Recognize supported provider command inputs conservatively
  - [x] Present supported operations with an accurate result and useful identifiers
  - [x] Preserve errors, meaningful results, task links and stream grouping
  - [x] Run focused behavior checks and lint, then review

**Files:** `apps/desktop/src/renderer/stream/` rendering and tests.

**Done when:** Current CLI operations have useful compact presentations with safe fallback and focused tests pass.

**Verify:** `bunx vitest run src/renderer/stream/ToolCard.test.tsx src/renderer/stream/clowdyActivity.test.ts` and Biome on the changed stream files from `apps/desktop`; the parent runs the integrated gate and provider checks.

**Commits:** `7e099f3d` — compact Clowdy command activity. Checked: focused tests 83 passed; desktop typecheck and affected gate passed (19/19, exit 0); isolated Electron fixture exercised mixed commands and disclosures. Not checked: live provider traffic, Windows paths with spaces, packaged app and opening the task chip. The stage remains open for provider verification.

**Limits:** Ambiguous shell expressions, heredocs, file flags, errors, partial or unsupported results fall back to the shell view. Actual event and result coverage across Codex, Claude and Cursor remains to be established. The icon pack lacks clear neutral task, thread hierarchy, chat, workflow, comment, pull request and branch icons.
