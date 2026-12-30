# CI in chats

**Status:** verified 2026-12-30 @ fc03143dc

Clowdy follows CI for linked pull requests and merge requests. An agent can
also register a run explicitly. CI from a branch push attributed to the chat
is followed automatically, with runs grouped by commit. This automatic watch
wakes the agent on failure. For commands and wake behavior, see
[Following CI](../../../packages/system-skills/skills/orchestrate/references/git.md#following-ci).

- [CiRuns](../../../apps/daemon/src/runs/ciRuns.ts) owns the watcher lifecycle,
  chat updates, and agent wakes. [The daemon database](../../../apps/daemon/src/db/ciRuns.ts)
  stores watched runs so they can resume after a restart.
- [PullRequestCi](../../../apps/daemon/src/git/pullRequestCi.ts) is the shared
  reader for pull request checks. Keep the run card and pull request status on
  the same reader so both surfaces see the same jobs.
- [The forge reader](../../../apps/daemon/src/git/ciRuns.ts) normalizes GitHub
  Actions and GitLab pipelines into the [shared model](../../../packages/protocol/src/ciRuns.ts).
  Keep adjustments to provider results there when adding a CI state.
