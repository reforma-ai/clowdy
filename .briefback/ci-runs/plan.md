# CI Runs in the Chat

> Keep this plan current during implementation.

**Feature task:** `CLO-1053`
**Goal:** A chat shows the CI it waits for as a live card with jobs, steps, time and failures, and the agent is woken when it ends.
**Research:** `.briefback/ci-runs/research/current.md`

**Decisions**

The question card timed out and selected the recommended options. They are defaults the user has not confirmed.

- The card follows pull request checks and any run the agent follows.
- It sits at the end of the chat, above the files changed row.
- Clowdy watches the run and wakes the agent. The agent registers a run instead of keeping `gh run watch` open.
- Actions: Fix with the agent, Re-run failed jobs, Open on GitHub. No Cancel.
- The design is shown with sample data before anything is wired.

**Assumptions**

- Progress is counted in jobs. Time left is an estimate from past runs of the same workflow and is hidden without them.
- Logs are read only for a job that has ended.
- GitHub first. GitLab pipelines are a separate decision.

## Stage 1 — Design with sample data

**Stage task:** `CLO-1054`

- [ ] Complete

**Done when:** the user has seen the running, failed and finished states and settled the layout.
**Verify:** screenshots in light and dark, wide and narrow.
**Evidence:** `design/` holds the shots of the sample states. The card is in `packages/app/src/features/ciRuns/` and is not mounted anywhere. `CiRunPreview.tsx` has the sample runs: put it before `LastRunBanner` in `ChatView.tsx` and open the fixtures with `&worktree&ci=running`, `failed` or `passed`. App typecheck and Biome pass. Waiting for the user's feedback.
**Not done yet:** translations, tests, keyboard check, real data.

Stages 2 and 3 get their tasks when the design is settled.

## Stage 2 — Follow runs in the daemon

**Depends on:** Stage 1.

- [ ] Complete

Protocol types, storage, polling with ETags, failed log excerpt, time estimate, wake on end without doubling PR triage, agent command, skill guidance, re-run.

**Done when:** a followed run survives a daemon restart and wakes its chat once when it ends.
**Verify:** focused daemon tests with a fake GitHub, then one real run.

## Stage 3 — Live card

**Depends on:** Stage 2.

- [ ] Complete

Wire the card, its actions, translations, fixtures, and devices that lack the route.

**Done when:** a real run is followed from start to end in the chat, on this computer and on another device.
**Verify:** app typecheck, focused tests, screenshots, independent review.
