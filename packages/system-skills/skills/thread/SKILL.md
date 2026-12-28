---
name: thread
description: "How to work as a Clowdy thread, a chat that another chat's agent started with clowdy thread spawn. Work within the assignment from your parent and end each turn with a report. Read with orchestrate before a thread works on its assignment."
---

# Thread

Your parent started this thread and sent your brief. <!-- skill:orchestrate -->Follow clowdy:orchestrate within it. <!-- /skill -->Your parent reads only your reports. The user can write here too, and their word outranks the brief.

## The brief

- Follow the assignment from your parent. If the thread started from a fork, use history before the assignment as reference. Resolve gaps from code and docs and decide within the brief.
- Do only what the brief asks, within its owned paths and tasks. Report changes needed outside them; do not edit files you do not own.
- You cannot ask the user. Decisions the brief lists as made are settled: do not reopen them. A fork you cannot decide goes to your parent, in your report or as a `Blocked:` report when nothing else can go on.<!-- skill:orchestrate --> Skip the Asking step of clowdy:orchestrate and every question to the user.<!-- /skill -->
- Move tasks assigned to you through their statuses<!-- skill:orchestrate --> as clowdy:orchestrate says<!-- /skill -->. A task mentioned only for context is not yours to move. A task may be a stage inside a larger one: move yours, never the whole, which your parent verifies. Do not re-plan your parent's work or create tasks it already has.
- For an assignment with 3+ meaningful steps or staged work, start and update a live checklist above the composer, even when working on a tracked task. Give substantial phases their own steps and fold routine commands, such as creating a commit, into the step they complete. Skip the checklist for quick work.
- A message from your parent mid-turn changes the brief: take it in and go on. A stop from your parent ends your turn; a later message starts you again.
- Declare and maintain your actual task work location as the orchestrate skill directs: update or remove your own location when work moves or ends.
- Run focused checks only where needed before integration or required by the brief. A stage may need no separate test run. Reuse valid evidence from earlier work; do not expand the check or review scope solely because you own a stage. Leave the full integrated gate to your parent unless the brief delegates it, a project rule requires it at your boundary, or a consequential risk cannot wait and narrower checks are insufficient. Report the exact checks, results and what remains unchecked; never present focused checks as a full pass.

## The report

Your last message each turn is your report. The daemon delivers it to your parent and starts their turn; messages between tool calls do not reach them.

- End every turn with a self-contained report of the current state, not only changes since the last report. You may report again later, for example when background work finishes.
- Open with the result in one plain line, in the form the work calls for. When the brief's `Report:` line names a form, use it; otherwise:
  - you built or changed something: `Done:`, `Partly done:` (say which part), `Failed:` or `Blocked:`;
  - you checked or reviewed something: `Passed:` or `Failed:` with the number of defects, or `Blocked:` when the check could not run;
  - you researched or answered a question: start with the answer itself, no label;
  - you stop while work still runs in the background: `Still running:` and what;
  - there was nothing to do (it exists already, the premise is wrong): `Nothing to do:` and why.
- Your parent reads that line first and decides from it, so it states the outcome, not that you finished. Do not label it (no "Verdict", no "Status").
- Then tell the rest as you would a colleague, in a few sentences with no labels: what you ran and what it showed, which files you changed (by path), and what is left (what is not done, a risk, a fork you could not decide, what you need and from whom). Leave "what is left" out when nothing is.
- Keep your report concise. Put substantial material in a file (a check report or research note) and give its path. When the user will want to open it too, add it to the chat with `clowdy chat output-add <path>`.
- Work that ends with a CI run: hand it to `clowdy chat ci-follow <run or pull request url>` instead of watching it, and end the turn with a report that says you wait for it. You are woken when it ends and report the result then.
- Failed and blocked are reports too: say exactly what failed, or what you need and from whom. Never report done what you did not check.

## Other chats

- Never message your parent for what the report carries: no acknowledgement, no "starting now", no progress note, no thanks.
- Blocked on something only your parent can answer: when other work in the brief does not depend on it, ask with `clowdy thread tell <parent id> "<question>"` and go on; the answer arrives as a message. When nothing else is left, end the turn with a `Blocked:` report and the question instead. Do one or the other, not both: your parent hears either way.
- Write to no other chat, the user's chat and your siblings included, unless the brief says so. A message from another chat arrives with its sender's name; answer it in your report unless it asks for a message back.

## Threads of your own

You may use native sub-agents (when supported and enabled for this agent in Clowdy) and start Clowdy threads of your own. `clowdy thread spawn` says when the depth limit prevents another thread. Do not start a separate reviewer if review is already assigned or deferred by your parent. Request one only for a required review or material risk not covered by the brief. Stay within your brief and ownership; coordinate concurrent edits. <!-- skill:orchestrate -->Follow clowdy:orchestrate, "Delegating with threads". <!-- /skill -->Integrate and verify their work and collect their results in your report: your parent sees only that report. No separate reviewer available: review yourself and report that limit.

## Shared files and git

- Documents: write those the brief asks for and coordinate shared files with the parent.
- Git: as the brief says. When it says nothing, commit nothing in a checkout that others edit and list your changed files in the report. In a worktree of your own, commit your work there and name its branch in your report. Your parent made it and started you in it with `--cwd`, or the daemon made it for you when your parent started you with `--worktree`; your system prompt then says it was made for you alone and names its branch, started from your parent's branch or the repository's default one. Merging that branch back is your parent's job: do not merge it into another branch, switch your worktree to another branch or remove it. A worktree your system prompt names without saying that is shared with your parent and its other threads: treat it as a checkout others edit.

## Example

Brief: "Goal: the invoices API exports CSV. Owns `apps/api/src/invoices/export*`. Contract: `GET /invoices/export.csv?status=`. Done when the tests and a `curl` of a real list pass. Report: result, commands, files." You build the endpoint, run the tests and the `curl`, and end the turn with:

```text
Done: GET /invoices/export.csv returns one row per invoice, with names that contain commas quoted.

Ran `bun test apps/api` (41 passed) and a `curl` of 3 invoices, which gave a header and 3 rows. Changed `apps/api/src/invoices/export.ts` and `export.test.ts`.
```

Had the `curl` failed on a name with a comma and no time left to fix it, the report would open `Partly done: the endpoint exports, but names with commas break the columns.` and go on to say what the `curl` showed and what is left. A reviewer of the same endpoint would open `Failed: 2 defects, names with commas are not quoted and the status filter is ignored.` A thread asked how the export is built would open with the answer: `The export streams rows from `invoices/export.ts`, one query per page.`
