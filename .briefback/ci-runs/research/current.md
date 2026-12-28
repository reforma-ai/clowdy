# CI runs in the chat: current behavior and constraints

Read on 2026-12-27 at `54ac9ab92`.

## What exists

- `apps/daemon/src/runs/prTriage.ts` polls linked pull requests every 60 seconds and wakes the chat on failed checks, conflicts and comments, at most 5 cycles. It runs only for root chats with `Open PR` delivery and triage or merge when ready on. It skips a busy chat.
- `apps/daemon/src/git/pullRequestTriage.ts` keeps the names of failed checks and the count of pending ones, from the first 50 contexts. It has no jobs, steps, times, run IDs or links.
- `GitChecks` (`packages/protocol/src/git.ts`) carries counts only. The app shows them in the pull request chip.
- A run the agent watches is a background shell command (`gh run watch`), shown as its raw text by `RunningAgents.tsx`. `packages/system-skills/skills/orchestrate/references/git.md` tells agents to watch this way after a merge.
- The files changed row at the end of a chat is `LastRunPlate.tsx`, mounted through `afterBlocks` in `ChatView.tsx`.
- `chat_output_add` and `chat_pr_link` are the precedents for a record an agent adds to a chat: root chat storage, thread propagation, an event, an HTTP read, a CLI command.

## GitHub facts

Observed on release run 52190447395 and through the public API:

- The jobs of a run include their steps, with status, conclusion, start and end.
- The jobs response has an ETag. GitHub documents that an authorized 304 does not count against the primary limit of 5,000 requests an hour.
- The log of a job that is still running answered 404. The log of a finished job is available.
- The `clowdy-app` GitHub App has `actions: write` and `checks: read`.
- A pull request's checks and a workflow run are different things. This repository runs no CI on pull requests, so checks alone would not show its releases.

From the documentation: the jobs response has no dependency (`needs`) field. A job that has not been created yet, such as `publish`, is absent from the response. Showing it needs the workflow file at the run's commit.

## Not checked

- The user token of the GitHub App against the Actions endpoints, and whether existing installations accepted the current permissions.
- GitHub documents the re-run endpoints. None was called.
- GitLab pipelines.
