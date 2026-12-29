# CI Runs in the Chat

> Keep this plan current during implementation.

**Feature task:** `CLO-1053`
**Goal:** A chat shows the CI it waits for as a live card with jobs, steps, time and failures, and the agent is woken when it ends.
**Research:** `.briefback/ci-runs/research/current.md`

**Decisions**

Confirmed by the user.

- The card follows pull request checks and any run the agent follows.
- It sits at the end of the chat, above the files changed row, which stays.
- Clowdy watches the run and wakes the agent when it ends. The agent registers a run instead of keeping `gh run watch` open.
- Actions: Fix with the agent and Re-run failed. No Cancel.
- The link to the run is in the card's header. No time estimate.
- The CI part of PR triage is removed. Conflicts, bot comments, human comments with auto-reply and Merge when ready stay.

**Assumptions**

- Progress is counted in jobs.
- Logs are read only for a job that has ended.
- GitHub and GitLab are both read. GitLab names no steps inside a job.

## Stage 1 — Design with sample data

**Stage task:** `CLO-1054`

- [x] Complete

**Evidence:** `design/` holds the shots. Commit `5c3eb8f28`. Approved by the user.

## Stage 2 — Follow runs in the daemon

**Stage task:** `CLO-1059`
**Depends on:** Stage 1.

- [x] Complete

**Done when:** a followed run survives a daemon restart and wakes its chat once when it ends.
**Verify:** focused daemon tests with a fake GitHub, then one real run.
**Evidence:** commits `bbd4cd516` and `e785edf80` (review fixes). A throwaway daemon followed a public GitHub run to its end and woke its agent. `ci-reader`, `ci-runs`, `pr-triage`, `autopilot`, `tools`, `http` and `backend-route-drift` tests pass. Two failures in `cli.test.ts` are also there without this work.

## Stage 3 — Live card

**Stage task:** `CLO-1060`
**Depends on:** Stage 2.

- [x] Complete

**Done when:** the card shows real runs, its buttons work, and a device without the route shows nothing.
**Verify:** app typecheck, focused tests, screenshots, independent review.
**Evidence:** commits `0281a56ef` and `0b9205464` (review fixes). App tests for the card, the stream, the stores, the transport and the chats pass. One failure in `SummaryBlocks.test.tsx` is also there without this work.

## Stage 4 — GitLab as fully as GitHub

**Stage task:** `CLO-1088`
**Depends on:** Stages 2 and 3.

- [x] Complete

**Done when:** a failed GitLab job shows why, its pipeline can be started again from the card, and a pipeline without a merge request is followed by address, by ID or when an agent watches it with `glab ci status`.
**Decisions:** a pipeline that stops at a manual job has ended, as failed when one of its jobs failed. A trigger job is one row that links to the pipeline it started.
**Verify:** focused daemon tests with fake answers, read-only runs against a real self-managed server, independent review.
**Evidence:** commit `88d298bef`. Failed, manual and passed pipelines and two merge requests of a real self-managed server were read right. The review gave nine findings, all fixed.
**Not checked:** a re-run on a real GitLab server, which needs the user's permission.

## Stage 5 — One source for the CI of a pull request

**Stage task:** `CLO-1090`
**Depends on:** Stage 4.

- [x] Complete

**Done when:** the card, the row in Changes and Info, its popover and Merge when ready take the CI of a pull request from one reading, counted by one function, and change together.
**Decisions:** `PullRequestCi` in the daemon is the only reader and keeper. The device tells each change with `pullRequest.ci.changed`. In the app an event wins over a read that began before it.
**Verify:** focused daemon tests, counts compared with `gh` on real public pull requests, independent review.
**Evidence:** commit `763dbcc3f`. The counts of six public pull requests matched `gh`. The review of stages 5 and 6 gave ten findings. Nine are fixed. Re-run stays visible to those who do not own the device, as Sync and Create PR do.

## Stage 6 — CI in the row of a pull request

**Stage task:** `CLO-1089`
**Depends on:** Stage 5.

- [x] Complete

**Done when:** the counter in the row opens a popover with the jobs, steps, failure and actions of the card, for GitHub and GitLab.
**Decisions:** confirmed by the user: a popover, and Fix with the agent puts the request into the message box of the current chat without sending it. The row shows progress while CI runs. The jobs are read only while the popover is open.
**Verify:** app typecheck, focused tests, screenshots in both themes and narrow windows, independent review.
**Evidence:** commit `69942efb3`.
**Not checked:** a re-run on real GitHub or GitLab, which needs the user's permission.

## Stage 7: CI of a push, one card for a commit, pull request on the chat row

**Stage tasks:** `CLO-1100`, `CLO-1101`, `CLO-1102`
**Depends on:** Stages 5 and 6.

- [x] Complete

**Done when:** a chat that pushed shows the runs of that commit without a pull request, all runs of a commit are one card with the names of the site, and the row of a chat shows its linked pull request.
**Decisions:** confirmed by the user: a failure after a push wakes the agent in Copilot and Autopilot, a success does not. The push is found in git's journal of the remote branch, since a script may have made it. When it cannot be told which chat pushed, no chat shows it. The push of a tag and a push from the app's own buttons are not covered. The name an agent gives a run is for its own message only.
**Verify:** focused daemon and app tests, real pushes and runs read, screenshots in both themes and on a phone, independent review.
**Commits:** `1dd560273` CI of a push and one card for a commit, `d23096a75` pull request on the chat row.
**Evidence:** `ci-runs` 73, `ci-reader` with `gitlab-pipelines` 53, `pull-request-ci` with `pr-triage` 27 tests pass, as do the app's `ciRuns`, `changes` and `agents` folders and the tasks screen. Daemon and app typecheck and Biome are clean. Read from GitHub: the deploy of `f154f165a` and the four workflows of a commit in another repository, with the same jobs as its site. The journal is read in 2 ms. An independent review had 12 findings, all fixed.
**Not checked:** the running app, which gets this once the branch is in `next`, a real failure that wakes an agent, and a push on a real GitLab.

## Review

Two independent reviewers read the daemon and the card. All 25 findings are fixed. What the fixes settled:

- A result is told only after a read that came later than its settle time and than the last turn of the agent it goes to.
- Every chat that asked is told, and each ends only its own wait.
- A read that fails is an error for the agent, never "no checks".
- An agent that waits for a pull request that is merged or closed is told so.
- Failed and cancelled checks count to the same limit of five. An agent that asks on its own is still told after it, with the advice to stop.

**Not checked:** a re-run on real GitHub and the GitHub App credential.

**Full suite:** run on the branch with `next` merged in. Six tests fail the same way on `next` alone (three in `cli.test.ts`, one each in `skills-vocabulary`, `SummaryBlocks` and `SidePanel`). The other seven passed when run again.
