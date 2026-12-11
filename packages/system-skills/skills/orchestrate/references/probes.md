# Probes: ways to break a change

Pick distinct probes that fit the risk and are not already covered by valid tests. A probe is a real run with a real observation. Record input and result concisely.

## By kind of change

| Kind | Probes |
| --- | --- |
| User interface | Empty state, one item, a thousand items. Very long text; accents, quotes, angle brackets, emoji. Double click on every action. Reload mid-action. Narrow resize. Keyboard only (tab order, Enter, Escape). Backend error: does the UI say so? Slow backend: does it show progress? |
| API or service | Missing and extra fields, wrong types, empty or huge body. Same request twice (idempotent?). Two at once. Unauthorized, wrong role, another user's id. Unknown id. Pagination edges (first, last, beyond). |
| Command line | No arguments, wrong arguments, `--help`, path with spaces, missing file, no permission, stdin closed, Ctrl-C midway, run twice. |
| Data and migrations | Empty database, old data with nulls and old formats, largest realistic table. Run the migration twice. Roll back or restore: can it be undone? Does old data still display? |
| Files, parsing, formats | Empty file, one line, no trailing newline, CRLF, BOM, encodings, a quote or separator inside a value, very large file. |
| Background work and processes | Cancel midway, kill and restart, two at once, crash between two steps (is state consistent?), leftover lock or process. |
| Configuration | Missing variable, wrong value, default path, no network. |
| Docs or skills | Follow the instructions literally, as a newcomer, in order. Do the commands exist? Do the links work? Do two documents contradict each other? |
| A fix | The original bug no longer reproduces (same repro). Neighbors of the fixed code: same function with other inputs, other callers. |

## Beyond the change

- **Callers.** `grep` each changed function, type, route, setting. Does every caller still fit the new behavior?
- **Neighbors.** Check neighboring modules where a changed contract or shared behavior could regress.
- **Weak tests.** Would the new tests fail if the feature were deleted? When confidence is low and the risk warrants it, break or delete the feature in a scratch copy and see. Tests that mock the thing they test prove nothing.
- **Leftovers.** Debug output, commented code, `console.log`, stray files in `git status`, a dev server still running.
- **Docs.** Does the behavior in relevant project documents still match what you saw?

## Failing before the change

A gate fails: the change, or did it fail already? Reuse valid baseline evidence. If needed, check the smallest relevant failing command at the base state in a scratch copy. Do not stash or reset in the shared checkout:

```bash
git worktree add "$TMPDIR/base-check" <base commit or HEAD>
cd "$TMPDIR/base-check" && <install if needed> && <the same command>
cd - && git worktree remove --force "$TMPDIR/base-check"
```

Uncommitted work is not in that copy, so a failure there predates the uncommitted changes. Record it under "Known limits" of the task. A pre-existing failure is not a defect of the change, but it can make a criterion unverifiable: then it is `blocked` for that criterion, with the exact command and output.

## Flaky results

Run the failing test or step three times. Fails every time: defect. Fails sometimes in code the change touched: defect ("intermittent", with the counts). Fails sometimes elsewhere: record pre-existing flakiness with the counts; do not hide it, do not blame the change.

## Evidence that is not enough

- "It compiles" for a behavior change.
- A unit test that passes while the real flow never ran.
- A bare claim of success, a green badge without scope, or a report without recorded evidence.
- Output from a state whose relevant inputs have since changed. Rerun affected checks; reuse unaffected evidence.
