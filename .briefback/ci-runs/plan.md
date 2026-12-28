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

## Review

Two independent reviewers read the daemon and the card. All 25 findings are fixed. What the fixes settled:

- A result is told only after a read that came later than its settle time and than the last turn of the agent it goes to.
- Every chat that asked is told, and each ends only its own wait.
- A read that fails is an error for the agent, never "no checks".
- An agent that waits for a pull request that is merged or closed is told so.
- Failed and cancelled checks count to the same limit of five. An agent that asks on its own is still told after it, with the advice to stop.

**Not checked:** a re-run on real GitHub and the GitHub App credential.

**Full suite:** run on the branch with `next` merged in. Six tests fail the same way on `next` alone (three in `cli.test.ts`, one each in `skills-vocabulary`, `SummaryBlocks` and `SidePanel`). The other seven passed when run again.
