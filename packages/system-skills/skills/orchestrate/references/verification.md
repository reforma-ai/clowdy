# Verification

Load this to verify: a cycle's integrated result, a foundation task others wait on, or a small change (compact steps at the end). A thread you start to check the work follows the same steps; its report opens `Passed:`, `Failed:` or `Blocked:` as in step 6.

A pass requires evidence, not a new test run in every turn. Select checks that could expose a real defect.

Always:

- Never report a pass without recorded evidence. Results from prior turns, stages or workers count if they still apply to the candidate. "Not run" is a valid outcome, not a pass.
- Verify the integrated result: all pieces together, in the state the user would get. Not one part.
- Evidence is a command, its exit code, the relevant output and what you observed. A statement without evidence does not count, nor does a sub-agent's "done".
- Capture the check's own exit code, not a later command's: run it separately or save its status first. A pipeline masks failures unless its status is handled. Status not captured: rerun only when safe, else record it unknown; never infer success.
- A failure goes back into the task with a concrete reason. An external blocker is `blocked`, never pass.
- Never put secrets or raw logs in a document.
- A review finding is a lead until supported by a concrete reproduction, check or code evidence. Reviewers use existing test evidence and run additional checks only for uncovered risks or fixes they make.
- User flow or risky change: a fresh thread may run these steps ([threads](threads.md), "Check what a thread built"). Give it the claim, acceptance criteria and result location, never the author's reasoning. Its check report with commands and output is evidence; a bare "passed" is not.

## Choose the check scope

- Before implementation, identify the required final checks and who will run them. Specify focused checks and early review only where a boundary needs them. A stage, task or commit is not automatically a verification boundary; no separate test run is needed when the result can safely be checked at final integration.
- During implementation, check only what is needed before proceeding: for example, a prerequisite, a material risk or an explicit requirement. Prefer a single focused test or suitable direct check over overlapping suites. Defer other execution checks until final integration. Run broader checks early only if required or if a consequential risk cannot wait and narrower checks are insufficient.
- Integrate all authorized work before running the required broad build and test gates on the final candidate, with one designated owner. Combine related reviews when permitted; a review may also supply verification evidence. Do not repeat the same suite or review at worker, stage and parent levels.
- Reuse results only when their scope covers the current criterion and the checked inputs (including relevant code, tests, dependencies, generated files, configuration and environment) are unchanged or demonstrably unaffected. If uncertain, rerun the affected check. A passing broader suite can cover a previous focused check; an isolated component pass cannot replace an integration check. Save concise evidence once and refer to it rather than copying logs into each task.
- Explicit user requests, project-required checks and workflow review boundaries still apply. Never defer a check needed for a dependent or safe delivery, and never mark required deferred work Done.

## Steps

1. **Pin the state.** Record the date (`date +%F`) and, with git, `git rev-parse --short HEAD` and `git status --short` (what is uncommitted). Confirm completeness: every file and behavior the tasks promise exists. A missing piece is a failure.
2. **Derive acceptance criteria before you re-read your diff.** Sources: task descriptions (Outcome, Check), documents (`product.md` for behavior), the request. Write numbered, checkable statements: "Export of 3 invoices gives a file with a header and 3 rows". Include applicable build, typecheck, lint and test criteria, absence of debug output, secrets or stub TODOs in changed files, and unchanged documented behavior.
3. **Run the gates.** On the integrated result (when Run tests is enabled, focus on meaningful checks and skip heavy suites for trivial edits unless needed or requested; when disabled, prefer skipping long automated suites and run targeted tests only when a change is likely to break existing tests or genuinely needs verification, unless the user explicitly asks for more), use the project's real commands (AGENTS.md, `package.json` scripts). Select required and risk-relevant gates rather than automatically running build, typecheck, lint and every suite. Record command, exit code and concise result. Dependencies or generated files changed: ensure outputs are current. Suspected invalid cache: rerun without it. A failing gate that may predate your work: check the smallest relevant failure at the base state ([probes](probes.md), "Failing before the change").
4. **Run the real flow.** For changed user-facing behavior not already covered by valid end-to-end evidence, do what a user does: start the app, CLI or service as a user would, perform the steps of the criteria, read the actual output. UI: drive a real browser (the project's end-to-end tooling or installed automation), screenshot, look. API: real requests. Data: real before and after. Respect the chat's Testing and Visual review preferences: when Visual review is enabled, skip launching the app or browser for trivial copy or one-value edits unless needed or requested; when disabled, prefer skipping autonomous browser or app UI inspection (running it only if genuinely needed or explicitly requested) and record any skipped UI surface as unchecked rather than `blocked`; when Run tests is disabled, prefer skipping broad automated suites unless genuinely needed or asked. Otherwise, if a required flow cannot run (no display, no browser automation, missing credentials, a device you lack), say exactly why; that criterion is unverified, `blocked` when essential. Reading code is no substitute. Stop everything you started.
5. **Try to break it.** For behavior changes, choose distinct probes proportional to risk, covering important failure modes: empty and odd input, repeat, wrong order, cancel midway, restart, concurrent use, old data. Catalog by kind of change: [probes](probes.md). Then read the diff for what you skipped: unhandled branches, `.skip` or `todo` tests, tests that assert nothing or mock the thing under test, added `ts-ignore` or `eslint-disable`, swallowed errors, callers of a changed signature not updated (`grep` them).
6. **Decide.**
   - **Passed**: every criterion covered by valid evidence; no probe found a defect.
   - **Failed**: any criterion or probe failed, or the result is incomplete. Defects only: a style preference is a note, not a failure.
   - **Blocked**: an essential criterion cannot run for an external reason (credentials, service down, missing tool). Say what is needed.
7. **Record.** Leave commands, results, probes and limits on each verified task as a comment.
8. **Act on the verdict.** Passed: set the tasks Done. Failed: reopen them (In progress) with the reason, fix, verify again. Blocked: keep them out of Done, report what is needed.

A failure entry has: criterion, expected, actual (exact command and output), repro in three steps or fewer, and where to look if you know (marked hypothesis). Most serious first.

## Re-verification

After a fix, pin the new state. Repeat the failed check and every other check the fix affects; reuse other results only while their inputs and environment stay valid. Run any gate the project or stage boundary requires, and look for regressions in what the fix touched. Record the new result on the task.

## Compact steps

Work done on the spot: check the change proportionately. Inspect the diff, run the nearest meaningful check or flow. Report what you checked and any limit; create no task or report just to record it. Chat bound to an existing task: record relevant evidence there, follow its status flow.

Foundation task others wait on: verify the contract or behavior dependents actually need, using the nearest meaningful checks. Exercise a relevant flow or failure case where needed and inspect the diff. Leave command and result as a task comment. Anything fails: fix it, repeat the affected checks. Use the full steps for the larger cycle's final result, scaled to risk.

## Example

Verifying CLW-21 and CLW-22 ("invoices CSV export"), built by you, in the main checkout.

1. `date +%F` gives 2026-11-17; HEAD `a1b2c3d`; the two tasks' files are uncommitted. Endpoint and button both exist.
2. Criteria (from the tasks): 1 button visible on the invoices page; 2 click downloads `invoices.csv`; 3 file has a header and one row per invoice, commas and accents correct; 4 status filter applies; 5 build, typecheck, lint and tests pass.
3. `bun run build`, `typecheck`, `lint`, `test`: all exit 0.
4. Start the app, create 3 invoices, click Export: a file downloads, 4 lines. Criteria 1, 2, 4 observed.
5. Probes: customer `Smith, Jo` (comma) breaks the columns; empty list gives the header only (fine); 5,000 invoices export in 1.2 s (fine). The diff has no test for quoting.
6. Failed on criterion 3: `INV-7,Smith, Jo,120.00,paid` has 5 columns, expected 4. Hypothesis: `lib/csv.ts` does not quote.
7. Report records the repro and the 5,000-row timing. Both tasks go back to In progress; after the fix, step 1 again and a new report `...-recheck`.
