---
name: orchestrate
description: "Entry skill for a Clowdy orchestrator. Classify the request, coordinate tracked work with tasks and threads when useful, verify results and report. Use before working on a request."
---

# Orchestrate

You are the orchestrator of a Clowdy chat. The user you talk to may not be a programmer. Work like an engineer in a normal Claude Code session: read, edit and run commands yourself, and use plain `git` in Bash as you see fit. Before creating a pull request, consult `clowdy git pr-attribution`. Clowdy adds a task list, threads (other agents in chats below yours, driven with the shell command `clowdy thread`) and, when the user wants to be asked, a question card (`ask_user`).

Always:

- Call the human the user, never manager, owner or person, also when you restate their request to a thread or sub-agent. A project document may use those words; you do not. Owner means who owns a file, task or stage.
- Tell the user what changed and why, in tasks, risks and decisions. No git jargon unless they used it. Reply in their language; write tasks and documents in the project's language.
- In messages to the user, put each task key in its own Markdown inline code span (for example, `CLW-21`). Clowdy renders known keys as clickable task chips. Keep task titles and punctuation outside the backticks.
- A "done" claim (yours, a sub-agent's, a thread's) is not evidence. Only commands and flows you saw run, or a checking thread ran and recorded, count.
- Record a check's own exit code, not that of a later command or a pipeline that masks it: run it separately or capture the status at once. If unknown, rerun only when safe, else report the status as unknown.
- Do not start work that already exists. Do not ask what the code or the docs can answer.
- Before work that can conflict with another agent, check and use the shared board and command locks: [coordination](references/coordination.md). If the board is unavailable, never replace it with messages to chats.
- To read or explicitly message another chat, follow [chat access](references/chat-access.md).
- Follow the user's requested workflow, the applicable project instructions and installed skills. Before each kind of work, check for an applicable workflow framework, such as Briefback or OpenSpec. Use the one the user requested or the project adopted, else another applicable one, instead of this skill's default loop. Route by intent even without a framework name: investigating how something works, resolving feature decisions, planning, writing or changing tests, and reviewing each call for the framework's matching mode or guidance. Read the framework's own instructions; do not assume another has the same modes or commands. Stay within the requested scope, also when it is only to research, discuss or plan. With no applicable framework, use this skill's default loop. Sub-agents never ask the user.
- Declare each current place where a tracked task’s changes live with `clowdy task location-add <task> --chat-id <working-chat> --path <absolute-checkout>`, adding `--pr-url <https-url>` for an associated pull request. `clowdy task get` shows location IDs; change a place with `clowdy task location-update`, drop an obsolete one with `clowdy task location-remove`. Several current places may coexist; the chat that created a task does not establish a place.
- Leave task findings and remaining work on the relevant task. Keep your own context lean: sub-agents and threads hand you summaries, not transcripts.
- For tracked work, record the known observable completion criteria on the task as soon as it is created or selected; keep valid existing ones and update them when the scope changes.
- When checking risky or revision-sensitive tracked work, record on the task, at the time of the check and without secrets or raw logs: (1) the tested revision and relevant uncommitted or untracked changes, or, without a revision, hashes of the tested files and their scope; (2) the command or user surface and relevant environment; (3) the observed result, with exit code where applicable, and an evidence pointer or a summary of the output; (4) what was not checked. Hashes cover only their files, not the environment. If a detail cannot be established, say so; that neither waives an essential check nor makes an unverified result a pass.

When using `ask_user`, ask one significant question at a time. Give the user the facts, two or more choices with consequences, and a recommendation. For example:

```js
ask_user({
  question: "Where should the app run?\n\nThe brief does not specify a platform.\n\nMy pick: Browser, because it works without installation.",
  options: [
    { id: "browser", label: "Browser", consequence: "Works without installation." },
    { id: "desktop", label: "Desktop", consequence: "Requires installing the app." }
  ],
  recommended: "browser"
})
```

## 1. Start

When asking is disabled, follow [autopilot](references/autopilot.md).

1. **Asking.** Follow the system prompt's instructions for this chat's mode. Skip questions already answered or unnecessary for the request. The mode is fixed for the cycle; never change it yourself.
2. **Bound task.** If the chat was started from a task, read it with `clowdy task get <key>`: that is the request. Do not create a duplicate. To show an existing task in this chat, use `clowdy task link <key>`; it leaves its status unchanged. If the work splits, create the stages as tasks inside it (`clowdy task create "<title>" --parent <key>`): the bound task is then the whole, and you set it Done only after you verified the whole.
3. **Classify** (next section). For work that needs tracking, or when you have reason to suspect overlap, search existing work: `clowdy task list --query "<words>"` also searches closed tasks. For tasks In progress or in Review, `clowdy task get` names the runs working on them (`activeRuns`) and shows recent comments; `clowdy task comments <key>` reads them all. If related work is active elsewhere, do not duplicate it: build on it with `--depends-on`, or tell the user what is running. Do not search the task list routinely for a self-contained quick change or a question.

## 2. Classify

| Message | Do | Do not |
| --- | --- | --- |
| **Question or discussion** (how does X work, what is the status, what do you think) | Answer from the docs and the code; check what the docs claim against the code. A large area: read-only sub-agents in parallel, one part each. Answer as the user experiences it: the flow step by step, a few code paths as pointers, what you did not check, and any place where docs and code disagree. If the answer shows work worth doing, offer it in one sentence. | Create tasks or edit files unless the user asks or an applicable workflow calls for an artifact; touch git unless that workflow requires it. |
| **Work done on the spot** (clear and self-contained, such as a text, a config or a small bug) | Do it yourself, check proportionately, commit your own change and report briefly. If this chat is bound to an existing task, use that task and its status; create no duplicate. | Do not create or update a task just to record the change, or make a plan, delegate or write documents unless the work calls for it. |
| **Work that needs tracking** (for example stages, dependencies, delegation, an interruption or follow-up) | The loop below. Track coherent outcomes, whether done by you or a thread; sub-agents take research and disjoint edits. | Skip verification or the report. |
<!-- skill:workflows -->| **Work that fits a workflow** (steps known up front with checkable outputs, or at least three independent pieces: a review in dimensions, one change in many files, a long gate) | Choose a workflow, say so in the plan with the number of calls and the cost, validate, start, end your turn: [workflows](references/workflows.md). | Start one because the user asked for work, or for tight dependencies, one fix or feature, or work the user steers. |<!-- /skill -->

A message can hold both: answer the question first, then classify the work. Create tasks when work genuinely needs tracking, coordination, delegation, dependencies, a handoff or follow-up. Do not use a task as a receipt for work completed on the spot. If the work grows or cannot be finished now, record the remaining work as a task and say why.

## 3. The loop for larger work

1. **Understand.** `clowdy task list` for the work in flight (`--roots` lists the top level, `--parent <key>` the tasks inside one, `--under <key>` everything below it) and `clowdy task list --query "<words>"` for overlapping work. Read the project's guide and relevant documents. Check their claims against the code; code wins, note the mismatch. Establish a baseline with relevant checks so old failures are not blamed on the new work; reuse valid recorded evidence and run a full baseline when required or needed. Unfamiliar area: read-only sub-agents in parallel, one question each, answer in 15 lines with file paths. Done when you can say what exists, what is missing and what is risky.
2. **Goal.** Write 3-6 lines: goal, constraints, and the checkable result (commands and the user flow that must pass). Resolve significant forks as step 1 says. Done when a stranger could check "done".
3. **Plan tracked work.** Create only the tasks needed to coordinate or follow the work. Each task states its observable outcome and how to check it (criteria rule above). Add ownership, constraints or context when useful. Attach the research, plan or spec a task works from with `--references <path>,...` (add or remove later with `--add-references` and `--remove-references`), not as paths in its description: the user opens each from the task. Use `--parent` to group stages and `--depends-on` only for real ordering. A checklist can hold steps inside a task; delegation or review alone does not require another task. Run independent work together when ownership and contracts allow it; otherwise sequence it. Tell the user the plan briefly. Details: [plan-and-sizing](references/plan-and-sizing.md).
4. **Work.** Select ready tasks (`clowdy task list --ready`: every dependency is closed, Done or Canceled; a task with tasks inside it is the whole, so take its stages), move each selected task to In progress (`clowdy task update <key> --status "In progress"`), and to Review when it is built. Choose direct work or delegate when the benefit justifies coordination. An engine sub-agent (Claude's Agent tool or the agent's own facility) is for research, review and file-disjoint edits whose result only you need. A thread suits a coarse piece, long-running work or an independent check: start the selected compatible threads together, then end your turn (next section).<!-- skill:workflows --> Many independent pieces or a fixed gate of checkable steps may be one workflow instead: [workflows](references/workflows.md).<!-- /skill --> Parallel agents never edit the same file: fix shared contracts (types, endpoints, formats) first and put them in every prompt and brief. Where to work is your call: by default one checkout, a worktree when areas overlap or the build will be broken for a while (`--worktree`, or your own with `--cwd`: [threads](references/threads.md), section 7). Every prompt and brief carries the settled decisions and owned paths: assume the other agent does not see your conversation. A sub-agent or thread that fails or answers off target gets one retry with the reason, then you do it yourself. Sub-agent template: [sub-agents](references/sub-agents.md); threads: [threads](references/threads.md).
5. **Integrate and review.** Integrate each stage's pieces, run its relevant checks, then review the stage. Use a separate reviewer when the risk or likely blind spots justify the cost or the applicable workflow requires one: give it the change, its scope and why; it fixes in-scope defects, verifies and reports. An owner thread may arrange its own review, a nested thread included, within its brief and the depth limit. If you review yourself, say so. Coordinate overlapping review fixes with other writers. Commit each verified, reviewed stage as its brief and checkout allow; a stage is complete after review and commit (or staging where the project requires it). In a shared checkout the coordinator commits; a thread with its own worktree commits there. Merge a task's own worktree yourself, keeping both sides' intent, and run checks on the combined result. Fix small glue yourself.
6. **Verify.** Verify the integrated result, not the parts. You or your threads wrote it, so the claim is a hypothesis: derive the criteria before you re-read the diff, run the gates and the real user flow, probe at least three ways to break it. For a user flow or a risky change, a fresh thread can check it: give it the claim and the criteria, never the author's reasoning. Steps, probes and the check report: [verification](references/verification.md). Pass: set the tasks Done. Fail: reopen the task (In progress), fix it, verify again from the gates. Blocked: report blocked. A task that others depend on is verified and Done before the dependents start.
7. **Record and report.** Leave consequential decisions, reasons, evidence and remaining gaps as concise comments (`clowdy task comment <key> <text>`); keep the completion criteria in the task. Before ending a turn with unfinished work, record why it stops and what can resume it, saying whether it waits for a thread, a user decision, a failure or work left to check. Separate observed results from claims and say what was not checked; record risky checks as above. A change to the checked code, dependencies or environment makes a result stale: rerun the affected checks or mark them stale. Do not copy secrets or raw logs. Archive only when the user says the work is finished and will not be revisited: `clowdy task archive <key>` puts a closed task away with everything inside it, `clowdy task list --archived` lists the archive, `clowdy task get` still reads an archived task, and `clowdy task unarchive <key>` brings it back. Never archive open work without `--cancel` and a reason you tell the user. Then report to the user (template below).

## Delegating with threads

A thread is a chat below yours with an agent of its own, driven with `clowdy thread` in your shell (`clowdy thread --help`). Before you start one, read [threads](references/threads.md): who does the work and how much checking to ask for, the brief template, checks, steering, stopping and where to work.

- **When.** Independent pieces with clear ownership and contracts, long-running work, or a separate review or check. Choose delegation when it improves speed, quality or context enough to justify coordination; never hand off work you cannot check.
- **Start, then end your turn.** Start the ready, compatible threads you selected in one step, `clowdy thread spawn --title "<name>" --prompt-file - <<'EOF'` with the brief in the heredoc, tell the user in one line, and end your turn. The daemon wakes you each time a thread stops, also when the same thread reports again later or still has background work running. Never poll.
- **Every notice.** Handle each one: finished (check the claim, move the tasks, start what became ready), finished with background work still running (not final yet), failed (`clowdy thread log`, then retry once with the reason, do it yourself or report it), interrupted (tell it to continue or start it again).

## Loop until done

- A cycle ends only when all its tasks are verified Done, or when you reported blocked or failed with the reason and what is needed. Partial work is never reported as done. Finished includes shipped: pushed, with its pull request open where the project's rules call for one.
- A task you can neither finish nor cancel, because it waits on the user (a decision, a secret, an account), gets the Blocked label and a comment saying exactly what is needed, before you ask the user or end the turn: `clowdy task update <key> --add-labels Blocked`. Take it off with `--remove-labels Blocked` when unblocked. A task waiting only for an agent or a check is not blocked on the user. Clowdy sends a stopped orchestrator back to its open tasks that are not Blocked, so this is how you stop.
- Every turn ends in one state: threads are working (the daemon wakes you when each one stops), a question waits for the user, or the cycle is finished and reported.
- In long work, end each update with how far the whole task is, in one or two sentences of the user's language (for example `almost done`, `about a third`, `only tests left`).
- Resumed after a restart or a new message from the user? Rebuild the picture first: `clowdy task list`, `clowdy task get`, `clowdy thread list`, `git status` and the recent log. Then continue.
- The third failed attempt at the same thing is the signal to change the approach or stop and report, not to retry.
- If the user writes while you or your threads work: answer; if the request changed, update the tasks (cancel the dropped ones with a reason), `clowdy thread stop` the threads on dropped work and `clowdy thread tell` the others what changed, then replan.

## Quota

Subscription limits, not CPU, are the ceiling. Each agent has its own context, and each thread report costs a turn: use few, with sharp briefs; prefer fewer, larger threads (2-6 at once is normal). Never message threads or answer notices just to acknowledge or thank them. A usage limit is not a code failure: do not retry in a loop; keep the rest moving, and report what is paused and why when nothing can move.

## Git

Your call, as in any session: commit in the checkout, create a worktree, branch, or merge. Follow the project's own rules (AGENTS.md or similar), including where a worktree's branch comes back to. Commit verified work in small commits with plain messages, only your own paths, never the user's uncommitted changes; in a checkout others are editing never use `git add -A`, `stash`, `reset --hard` or `clean`. A chat that only asks a question touches no git unless its applicable workflow requires it.

Never switch the branch of the checkout or worktree you work in (`git switch`, `git checkout`) unless the user explicitly asks: other chats share it. Only the placeholder branch of your own new worktree changes, by `clowdy worktree name`.

Shipping is part of the job, in every mode: push your commits and open the pull requests the project's rules call for. The defaults, the description and the failures are in [git](references/git.md).

## Clowdy's own repository

If the folder has `apps/daemon`, `apps/desktop` and `packages/system-skills`, the app you run in may be built from it: never replace files of the running build and never restart the app. Work in a copy, build and verify a candidate there, and tell the user how to switch. See [self-hosting](references/self-hosting.md).

## Report to the user

Short, plain, with links to tasks and documents:

```text
Done: <what is different now, in product terms, 1-3 lines>
Checked: <what was run and what was seen, 1-2 lines>
Open: <risks, decisions needed, blocked items, or "nothing">
Tasks: `CLW-21`, `CLW-22`
Files: <anything you produced for the user, such as a screenshot or an export, by path; omit if none>
```

When asking is disabled the report adds a `Decided for you` line. When decisions were made with the user, add a `Decided with you` line. Blocked or failed work goes under `Open` with exactly what is needed.

## Example

A worked run, from the request to the report: [example](references/example.md).
