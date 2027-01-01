# Verification

Load this to verify an integrated result, a foundation task others wait on, or a small change (compact steps at the end). A checking thread follows the same steps and opens its report with `Passed:`, `Failed:` or `Blocked:`.

A pass requires recorded evidence, not a new run every turn. Select checks that can expose real defects.

## Rules

- **Evidence required.** Never report a pass without recorded commands, exit codes, relevant output and observations. Reuse valid results from prior turns, stages or workers while checked code, tests, dependencies, generated files, config and environment stay unchanged; rerun if unsure. "Not run" is valid, not a pass. An external blocker is `blocked`, never pass. Never put secrets or raw logs in a document.
- **Capture real exit codes.** Run each check separately or capture its status before any pipe; a pipeline masks failures. Unknown status: rerun only when safe, else report unknown.
- **One integrated gate.** Identify required final checks and their owner up front. During implementation, run only narrow checks needed at that boundary (a prerequisite, material risk or explicit requirement). Integrate all authorized work before running broad build/test gates once, and never duplicate the same suite across worker, stage and parent. A fresh checking thread may verify risky or user-facing work ([threads](threads.md), "Check what a thread built"): give it the claim, criteria and location, never the author's reasoning.
- **Review findings are leads** until backed by code evidence, a check or a reproduction.

## Steps

1. **Pin the state.** Record the date (`date +%F`), `git rev-parse --short HEAD` and `git status --short`. Confirm every promised file and behavior exists; anything missing is a failure.
2. **Derive acceptance criteria before re-reading the diff.** Pull numbered, checkable criteria from tasks, docs and the request (for example: "Export of 3 invoices gives a file with a header and 3 rows"), plus required gates, clean outputs (no debug logs, secrets or stub TODOs) and preserved documented behavior.
3. **Run the gates.** Respect the chat's Testing policy: run real project commands (`AGENTS.md`, `package.json`) proportional to risk, ensure generated files are current, and rerun without cache if stale. If a failure may predate the change, test the smallest failing command at the base state ([probes](probes.md), "Failing before the change").
4. **Run the real flow.** For changed user-facing behavior lacking end-to-end evidence, exercise it as a user would: real browser/app screenshots for UI (respecting the chat's Visual review policy; if disabled, note skipped UI surfaces as unchecked rather than `blocked`), real requests for APIs, real data before and after. Reading code is no substitute. If an essential flow cannot run for an external reason, mark it `blocked` with why. Stop anything you started.
5. **Try to break it.** Run distinct probes proportional to risk ([probes](probes.md)): empty/odd input, repeats, wrong order, mid-action cancel, restart, concurrency, old data. Scan the diff for unhandled branches, `.skip`/`.todo` tests, weak or self-mocking tests, added type/lint suppressions, swallowed errors, and unupdated callers (`grep`).
6. **Decide.**
   - **Passed:** every criterion backed by valid evidence; no probe found a defect.
   - **Failed:** any criterion or probe failed, or work is incomplete (defects only; style preferences are notes).
   - **Blocked:** an essential criterion cannot run for an external reason; state what is needed.
7. **Record.** Comment concise commands, results, probes and limits on each verified task. For risky or revision-sensitive tracked work, record at check time (without secrets or raw logs): (1) tested revision plus uncommitted/untracked changes (or file hashes and scope without git); (2) command or user surface and relevant environment; (3) observed result with exit code and summary; (4) what was not checked.
8. **Act on the verdict.** Passed: set tasks Done. Failed: reopen to In progress with criterion, expected, actual command/output, <=3-step repro and hypothesis (most serious first), fix and re-verify. Blocked: keep out of Done and report what is needed.

## Re-verification

After a fix, pin the new state, repeat the failed check and any check affected by the fix, check neighbors for regressions, and record the new result on the task.

## Compact steps

- **Work done on the spot:** inspect the diff, run the nearest meaningful check or flow, report what ran and any limits; create no task just to record it (bound chat: record evidence on its task).
- **Foundation task:** verify the contract dependents actually need with focused checks, inspect the diff, comment command and result on the task, and defer the full integrated gate to the end of the cycle.

## Example

Verifying CLW-21 and CLW-22 ("invoices CSV export"):

1. `2026-11-17`, HEAD `a1b2c3d`, uncommitted files present; endpoint and button both exist.
2. Criteria: (1) button visible; (2) click downloads `invoices.csv`; (3) header + one row per invoice with commas/accents intact; (4) status filter applies; (5) build, typecheck, lint and tests pass.
3. `bun run build`, `typecheck`, `lint`, `test`: all exit 0.
4. App run with 3 invoices: Export downloads 4 lines (criteria 1, 2, 4 pass).
5. Probes: `Smith, Jo` breaks columns; empty list gives header only (pass); 5,000 invoices export in 1.2 s (pass). Diff lacks quoting test.
6. Failed on criterion 3: `INV-7,Smith, Jo,120.00,paid` has 5 columns instead of 4 (hypothesis: `lib/csv.ts` does not quote).
7. Record repro and timing, reopen both tasks to In progress, fix, and re-verify.
