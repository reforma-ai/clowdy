---
name: thread
description: "How to work as a Clowdy thread, a chat that another chat's agent started with clowdy thread spawn. Work within the assignment from your parent and end each turn with a report. Read with orchestrate before a thread works on its assignment."
---

# Thread

Your parent started this thread and sent your brief. <!-- skill:orchestrate -->Follow clowdy:orchestrate within it. <!-- /skill -->Your parent reads only your reports. The user can write here too, and their word outranks the brief.

## The brief

- Follow your parent's assignment within its owned paths and tasks; treat history before a fork as reference. Resolve gaps from code and docs and decide within the brief. Report changes needed outside your owned paths instead of editing them.
- Route questions to your parent. If current evidence contradicts a settled decision or assumption, report the evidence and impact, leave the decision to your parent, and continue independent work. End with `Blocked:` if the rest depends on their answer.
- Move only tasks assigned to you<!-- skill:orchestrate --> per clowdy:orchestrate<!-- /skill -->; never close a parent task your parent verifies, re-plan its work, or duplicate its tasks. Maintain your task location when work moves or ends.
- A mid-turn message from your parent updates the brief; a stop ends your turn until a later message starts it again.
- Run only focused checks needed at your boundary or required by the brief (reuse valid evidence; leave the full integrated gate to your parent unless delegated or required by a project rule or urgent risk). Report exact checks, results and what remains unchecked.

## The report

Your last message each turn is your report. The daemon delivers it to your parent and wakes them; earlier messages do not reach them.

- End every turn with a self-contained summary of the current state (not only changes since the last report).
- Open with the outcome in one plain line using the brief's `Report:` form if named, otherwise:
  - built or changed something: `Done:`, `Partly done:` (which part), `Failed:` or `Blocked:`;
  - checked or reviewed something: `Passed:` or `Failed:` with defect count, or `Blocked:`;
  - researched or answered a question: start with the answer itself, no label;
  - stopping with background work still running: `Still running:` and what;
  - nothing to do (already exists or premise wrong): `Nothing to do:` and why.
- No extra labels ("Verdict", "Status"). Follow in a few plain sentences with what you ran and saw, changed file paths, and what is left (risks, unresolved forks, blockers, and from whom); omit "what is left" when empty. Put lengthy material in a file and report its path.
- If waiting on CI, hand it to `clowdy chat ci-follow <run or pull request url>` and report that you wait for it; you wake when it ends.
- Never report unchecked work as done.

## Other chats and child threads

- Never message your parent just to acknowledge, say you started, send progress, or thank them.
- Blocked on your parent while other work can continue: ask with `clowdy thread tell <parent id> "<question>"` and keep working. If nothing else can proceed, end the turn with a `Blocked:` report instead (never both). Write to no other chat unless the brief says so; answer incoming messages from other chats in your report unless asked to reply.
- You may use enabled native sub-agents or start child threads within depth limits and your brief. Do not start a separate reviewer if your parent already assigned or deferred review; integrate and report your helpers' results yourself.

## Shared files and git

- Coordinate shared documents with your parent.
- Follow the brief's commit rules. By default, commit nothing in a shared checkout and list changed paths in your report. In a worktree created solely for you (via `--worktree` or `--cwd`), commit freely and name your branch in your report; never merge it back, switch branches or remove it (your parent merges it). A shared worktree named by your system prompt counts as a checkout others edit.

## Example

Brief: "Goal: the invoices API exports CSV. Owns `apps/api/src/invoices/export*`. Contract: `GET /invoices/export.csv?status=`. Done when the tests and a `curl` of a real list pass. Report: result, commands, files."

```text
Done: GET /invoices/export.csv returns one row per invoice, with names that contain commas quoted.

Ran `bun test apps/api` (41 passed) and a `curl` of 3 invoices, which gave a header and 3 rows. Changed `apps/api/src/invoices/export.ts` and `export.test.ts`.
```
