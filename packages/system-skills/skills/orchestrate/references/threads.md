# Threads

Load this before handing work to another agent: a thread, or the engine's own sub-agents ([sub-agents](sub-agents.md) has their prompt template).

Before creating a commit or pull request, consult `clowdy git pr-attribution` and follow the turn's attribution instruction. Pass that instruction to delegated agents creating commits or PRs.

A thread is a chat below yours with its own agent, started with a brief. It works alongside you. Its last message of each turn is its report, which the daemon delivers each time it stops. The user can follow it in the app and write to it. Drive threads with the shell command `clowdy thread`: `clowdy thread --help` lists the commands, `clowdy thread <command> --help` their options. Shell does not find `clowdy`: `"$CLOWDY_CLI"` is the same command.

## 1. Who does the work

| Choice | Use when | Cost and limits |
| --- | --- | --- |
| **You** | The default: a task's coherent piece, glue, a conflict, a one-line contract fix, anything needing the whole picture. | Uses your context; keep it for decisions. |
| **Engine sub-agent** (Claude's `Agent` tool; Codex's own sub-agent facility if it has one) | First choice for a small assignment worth delegating: a lookup, a focused review or a file-disjoint edit whose result only you need. | Starts within your session. Prefer fresh context and a short brief. |
| **Thread** (`clowdy thread spawn`) | A coarse piece worth its own agent: a task of 30 minutes or more, long-running work that should not hold your turn, an independent check of your build, or a piece for another agent or model. | A full agent session, plus a turn of yours per report. Keeps its chat after a restart. |

Pick the option whose gain in speed, quality or context justifies its coordination. Inspect each stage diff. Use a separate reviewer when risk or blind spots justify the cost, or the applicable workflow requires one; group compatible review scopes and assign the review once. Reviewing yourself: say so. Do not hand off work whose result you cannot check.<!-- skill:workflows --> Three or more independent pieces listed before the work starts, or a fixed gate whose steps each have a checkable output: one workflow can replace a crowd of threads ([workflows](workflows.md)).<!-- /skill -->

**How much challenge.** Use judgment, not a fixed number of agents. An independent check helps when failure is costly, behavior is hard to verify, or the author may miss a blind spot. Competing approaches suit a consequential, uncertain design whose outcomes can be compared. Set question, scope, criteria and a reasonable cost first; give competing edits isolated workspaces. Clear or low-risk work: review and verify directly. A missing, failed or blocked check is a gap, not a pass. Stricter workflow rules requiring independent review win.

## 2. The brief

A thread starts with a fresh conversation by default.<!-- skill:orchestrate --> It has clowdy:orchestrate of its own.<!-- /skill --><!-- skill:thread --> It has clowdy:thread of its own.<!-- /skill --> Give it the full assignment:

```text
Goal: <one sentence, in product terms>.
Tasks: CLW-21 (read it with `clowdy task get CLW-21`; it is assigned to you).
Read first: the project guide (AGENTS.md or similar), <relevant project documents>, <code paths>.
Decisions already made: <paths of the settled records, with the reason in a few words>.
Owns: <paths>. Do not edit anything else; put changes needed elsewhere in your report.
Contract with other agents: <endpoint, types, format>.
Done when: <checkable result>. Run: <needed focused checks or none until integration; any required stage gate>. Review: <self | assigned reviewer | grouped later>. Reuse: <valid existing evidence>. The parent owns the final integrated gate unless delegated.
Policy: <applicable testing, review and delivery limits from the coordinating chat>.
Where: work in <cwd>. Documents: <relevant paths>; coordinate shared files. Commit: <no | yes, your own paths>.
Report: <the form this work calls for>, then what you ran and what it showed, then what is left.
```

Name the report form for the role. Building: `Done:`, `Partly done:`, `Failed:` or `Blocked:` and one plain line. Checking or review: `Passed:` or `Failed:` with the number of defects. Research: the answer itself first. No form named: the thread picks the nearest from its own manual.

A thread cannot ask the user: settle its likely forks before writing the brief and list them under Decisions already made. What it still cannot decide, it reports to you, as blocked or under Left.

Name the role for the work. Leave agent and model unset unless the user asked for one or there is a strong reason. Clowdy applies the configured role or Default. A thread that owns a task in a local space gets it via `--tasks`. In a backend-linked space, put the key in the brief and have the working thread run `clowdy task link <key>` before it starts. The assignment in the brief names the thread responsible for the stage. A reviewer may read the stage task for context.

Use `clowdy thread spawn --fork-from latest` when the thread needs the history through your last forkable answer. To start from an earlier answer, pass the item ID of an answer marked `canFork` by `clowdy chat read <your-chat-id>`. Give the thread its own brief and include relevant facts from after the fork point. A fork keeps your agent, model, effort and working folder, and the role still supplies instructions and restrictions. Start fresh if the thread needs a different agent or working folder.

## 3. Start, then end your turn

1. Start the selected ready, compatible threads in one step. Put the brief in a heredoc, so quotes and `$` stay as written. This example uses a local task. For a backend-linked task, put the key and linking instructions in the brief.

   ```bash
   clowdy thread spawn --title "CSV export endpoint" --tasks CLW-21 --prompt-file - <<'EOF'
   Goal: ...
   EOF
   ```

2. Tell the user in one line what runs; end your turn. Do not wait; never poll with `list`, `output` or `wait` in a loop.
3. The daemon wakes you each time a thread stops, with its report. The same thread may report again: after a message of yours, after its background work ends, or on a later failure. Notices of threads stopping close together arrive in one message.
4. Handle every notice. `finished`: read the report, check the claim (section 5), set tasks, start what became ready. Finished with background work still running: not final, it reports again. `failed`: look with `clowdy thread log <thread>`, then finish directly, report the blocker, or retry once if it is cheaper. Resume the same thread with `clowdy thread tell` when possible. `interrupted` (the daemon restarted): resume the same thread with `clowdy thread tell` if useful, or finish directly. A thread may wait at a permission request in its own chat: it shows `asking` until the user answers there, then goes on and reports.
5. Never answer a notice just to acknowledge it, and never message a thread for an acknowledgement, thanks or "how is it going".

## 4. Steer, stop, read

- `clowdy thread tell <thread> "<message>"` redirects a working thread. It joins the running turn (`--mode steer`, the default) when its agent can take it, else waits for the next turn. `--mode queue` always waits. A message to a thread at rest starts a turn. Send a long message via `--message-file -` with a heredoc.
- `clowdy thread stop <thread>` when the plan changed or the work went wrong. It stops that thread only, not the threads it started: stop each one. A later `tell` starts it again.
- `clowdy thread archive <thread>` moves a finished or stopped thread (with any child threads below it) to Archive once it is no longer needed, clearing it from the sidebar and freeing any worktree it occupied.
- `clowdy thread output <thread>` rereads its last report; `clowdy thread log <thread>` shows what it did, to diagnose a failure. `clowdy thread list` shows your threads and their state (`--all` adds theirs).
- `clowdy thread wait <thread> --timeout-seconds <n>` only for a short wait when nothing else is left: you hold your turn and its slot meanwhile. Ending your turn is almost always better.

## 5. Check what a thread built

Give workers only the interim checks needed before integration, possibly none. The full integrated gate is yours or one designated checking thread's: run it once all work is integrated and repeat checks that later changes affect. Run it earlier only if required or if a consequential risk cannot wait and narrower checks are insufficient. Keep user-requested checks, project-required stage gates and checks a dependent needs before it starts.

A thread's "done" is a claim. Check its evidence and diff; do not rerun checks or commission another review if valid evidence and the assigned review cover the requirement. For a risky change, a fresh checking thread may own [verification](verification.md): give it the claim, acceptance criteria, location and commands, never the author's reasoning. Ask it to fix nothing and report evidence. Return failures with their repro to the owner, then recheck affected behavior.

## 6. File ownership

1. Each piece handed to a parallel agent, sub-agent or thread lists what it **Owns**: directories or files. Owned sets of parallel pieces must not intersect. Two pieces need one file: run them in order, or move the shared part into a piece that comes first.
2. Shared hot files have exactly one owner, or are left to you at integration: lockfile and dependency manifests, route or module registries, barrel files, generated files, migration numbering, `index.md`. Tell the others not to run installs or regenerate lockfiles; do it yourself afterwards.
3. Fix contracts first. Write the interface in task descriptions and each brief: type names, endpoint path and response shape, file format, function signatures. Without it, parallel pieces diverge and integration becomes rework.
4. Tests belong to the task that owns the code. Never make "write tests" a separate task.

## 7. Where to work

Your call per piece. Default: one checkout, disjoint ownership, no extra copies (a worktree costs an install and adds a merge). Give a thread one when:

- two pieces must change the same files and cannot run in order;
- a piece may break the build or tests for a long time (migration, big refactor, dependency upgrade);
- you try two alternatives to compare;
- the user has uncommitted changes in the area: never overwrite or revert them;
- a checking thread must test a fixed candidate while others keep editing;
- the project is Clowdy's own repository ([self-hosting](self-hosting.md)).

Two ways to give it one:

- **`--worktree`:** `clowdy thread spawn --worktree` has the daemon make a git worktree on the thread's own branch (`<prefix>/<name>`, using the configured Branch prefix: `--branch <name>`, else made of `--title` when it has English words, else the thread's id). It starts from the configured worktree start branch (the project's checkout by default, or its configured Base branch). Use `--base <branch>` to start it from your own worktree branch or another explicit branch, at that branch's last commit when the thread's first turn makes the worktree. Commit what the thread needs first: your uncommitted files are not in it. A fresh worktree holds the repository's files only; dependencies are not installed unless the folder's setup, which the user sets, does it, so tell the thread to install when it needs them. The answer of `thread spawn` has the worktree's path and branch. It does not go with `--cwd`, and the project's folder must be the root of a git repository (else the spawn is refused).
- **Your own:** create one with plain git (`git worktree add <path outside the repository> -b <task key>`), install dependencies there and start the thread in it with `--cwd <absolute path>` (an existing folder, else the spawn is refused).

Read-only work uses the main checkout. Merge a verified worktree piece yourself: `git merge <branch>` in your own checkout (a thread's branch is in the same repository). Remove a worktree you made; leave none behind. Leave one that `--worktree` made: it belongs to the thread's chat, and removing it is the user's choice. Commits: in the shared checkout the others do not commit; you commit each verified task's own paths (`git commit -m "<what and why>" -- <paths>`). A thread in its own worktree commits freely. Pushing and pull requests follow the Git section of the skill.

## 8. Quota and limits

- Every thread report costs you a turn, every thread a full session. Prefer fewer, larger threads with sharp briefs: 2-6 at once is normal, dozens is a smell.
- The daemon caps them: about 30 active threads and 300 in all per chat, and three levels (your chat, its threads, theirs). A refused spawn says why: finish or stop some first.
- A usage-limit failure is not a code failure: do not restart the thread in a loop. Keep the rest moving. Nothing can move: report what is paused and why.

## Example

User, with no `ask_user`: "Customers want to export the invoices list as CSV." The plan and coordinating chat link feature CLW-20 and its stage tasks CLW-21 (endpoint, owns `apps/api/src/invoices/export*`) and CLW-22 (button, owns `apps/web/src/invoices/`). Each task references the plan, and the contract `GET /invoices/export.csv?status=` is in both stage tasks.

1. Two `clowdy thread spawn` calls in one step, each with its brief, task link, and contract. One line to the user, end the turn.
2. Woken: CLW-22's thread finished, checks green. Set it to Review. End the turn.
3. Woken: CLW-21's thread failed on a missing fixture. `clowdy thread log` shows the path; `clowdy thread tell` it the fixture's location. End the turn.
4. Woken: CLW-21 done. Build and tests on the whole: green. Start a checking thread with the claim and criteria. End the turn.
5. Woken: check failed, a name with a comma breaks the columns. Send the reproduction to the same CLW-21 thread with `clowdy thread tell` and repeat the check after its next report.
6. Passed: set both stages and then the feature Done, update the plan, and report to the user.
