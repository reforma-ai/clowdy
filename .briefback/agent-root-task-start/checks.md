# CLO-740 implementation checks

Revision: e5dc4cefff15bb8a7680d7038eeb124fea696631 plus the uncommitted implementation.
The pre-existing bun.lock edit was not changed. No dependencies, live runs,
commits or pushes.

Commands from apps/daemon:
- bun test ./test/threads.test.ts --timeout 20000 -t task_start: exit 0, 3 pass
- bun test ./test/threads.test.ts --timeout 20000: exit 1, 116 pass, 2 fail.
  Both failures concern task_assignees absent from DELEGATION_TOOLS, unrelated
  to task_start. This run preceded the added third root test and final tool
  filtering/newline adjustments; the root subset was rerun afterward.
- bun test ./test/threads.test.ts --timeout 20000 -t 'a role that denies|every Clowdy tool':
  exit 1; isolates the same task_assignees failures
- bun test ./test/cli-args.test.ts --timeout 20000: exit 0, 37 pass
- bun run typecheck: exit 1; remaining errors only in untouched
  test/browser-electron.test.ts (Bun stdin/stdout types)

From packages/protocol: bun run typecheck: exit 0.

From root:
bunx biome check apps/daemon/src/runs/threads.ts apps/daemon/src/runs/thread-tools.ts apps/daemon/src/runs/tools.ts apps/daemon/test/threads.test.ts packages/protocol/src/commands.ts
Exit 0. Scoped biome --write also exited 0. git diff --check: exit 0.

Nearest suite extended: threads.test.ts, using its real daemon/ScriptEngine
fixture. Separate scenarios cover root identity and repeat refusal, concurrent
starts across async repository inspection, and stopped caller refusal.
Existing worktree tests exercise base validation and visible retryable failure.

Remaining: parent independent review; live provider/model resolution, backend
unsupported-path and authorization-revocation race assertions, root-specific
preparation failure/retry and prompt-content assertions are not independently
covered by the new tests. No full suite or live agents were run.

## Independent review (partial)

At e5dc4cefff15bb8a7680d7038eeb124fea696631 plus the scoped uncommitted implementation and the pre-existing unrelated bun.lock change, from apps/daemon: `bun test ./test/threads.test.ts --timeout 20000 -t task_start` exited 0 (3 pass); `bun run typecheck` exited 1 with errors confined to untouched test/browser-electron.test.ts lines 131, 132, 145 and 146. From the repository root, `git diff --check` exited 0. HEAD's delegation catalog does not contain task_assignees, but that observation alone does not establish a baseline test result.

Review incomplete: the requested authorization and revocation, prompt and attribution, explicit model, unavailable base, backend refusal, and root preparation failure/retry cases remain to be inspected and tested. No fixes or new tests were made in this review. No full suite, live agent, commit, push, or dependency install was run.

## Independent review continuation

At e5dc4cefff15bb8a7680d7038eeb124fea696631 plus the scoped uncommitted implementation and two added review tests (unrelated bun.lock unchanged): `bun test ./test/threads.test.ts --timeout 20000 -t task_start` from apps/daemon exited 0 (5 pass); root `bunx biome check apps/daemon/src/runs/threads.ts apps/daemon/src/runs/thread-tools.ts apps/daemon/src/runs/tools.ts apps/daemon/test/threads.test.ts packages/protocol/src/commands.ts` exited 0. Tests exercise scope and attribution payload, independent identity, and revocation after acquiring a tool, in addition to the existing duplicate and stopped-caller cases. Closest existing tests exercise thread delegation and root starts; neither checks these root-specific outcomes.

HEAD source comparison establishes the catalog omission predates this diff: HEAD's task-tools.ts defines task_assignees, HEAD's commands.ts omits it, and HEAD's threads.test.ts already has the catalog and role-denial tests. No baseline execution was performed.

Code trace: permission is re-read inside the transaction after asynchronous worktree inspection, before chat writes; task startability is checked in that same transaction. Explicit models are checked against an available successful model catalog and strictModel is set for the new run. The root omits parent and sender, carries the supplied prompt and attribution instruction, and uses the shared asynchronous worktree preparation path. The revocation test does not control the timing of git inspection. Explicit model rejection, backend refusal, and root-specific preparation failure/retry were not exercised independently. No implementation fix was made; further review and these checks remain outstanding.

## Parent completion review

Reviewed the remaining shared spawn, selection, chat creation and ACP strict-model paths directly. The implementation reuses workspace creation and its retry lifecycle, as requested; no new cleanup mechanism is required. No additional production defect was found. Added separate model-selection and invalid-base retry scenarios to the nearest root-start suite because those exercise distinct root outcomes. Moved the README entry into the feature overview.

At e5dc4ce plus this feature diff (unrelated bun.lock excluded), root subset: `bun test ./test/threads.test.ts --timeout 20000 -t task_start` exit 0, 7 pass. Scoped Biome exit 0; protocol `bun run typecheck` exit 0. Explicit unavailable-model enforcement was traced through catalog validation and ACP strictModel handling, not exercised with a live provider. Backend refusal and revocation specifically during git inspection were traced, not independently tested. Existing shared worktree failure/retry coverage is reused. No live provider or full monorepo suite run. Prior daemon typecheck remains blocked by unchanged browser-electron test typing.

Final combined thread/CLI run: `bun test ./test/threads.test.ts ./test/cli-args.test.ts --timeout 20000` exit 1: 158 pass, 2 fail, confined to the pre-existing task_assignees delegation catalog omission noted above. Shared worktree preparation failure/retry passed.
