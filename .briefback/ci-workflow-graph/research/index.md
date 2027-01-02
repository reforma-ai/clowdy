# CI workflow graph research

## Observed behavior

- GitHub returned three push-triggered runs for the merge of PR #164 (`d1c837a07`): Release Stable (`53165855155`), Release Canary desktop and Linux (`53165855212`), and Release Canary mobile (`53165855117`). The screenshot shows their jobs mixed in the PR card. All three had concluded successfully by the time of the lookup.
- The GraphQL checks reader in `apps/daemon/src/git/ciRuns.ts` already reads the Actions run database ID and workflow name for each check. It returns a flat job list and separate run IDs. The chat's consciously followed runs can also be combined into a flat job list in `apps/daemon/src/runs/ciRuns.ts`.
- `CiRunRow` passes the jobs to `JobSegments`. Each job gets a segment. `ComposerBannerSegments` switches to its dense treatment above 14 segments, which accounts for the dots in the screenshot.
- The individual Actions run reader resolves the workflow YAML at the run commit and parses `needs` to describe jobs waiting on other jobs. `CiJob.waitsFor` is a live description of unfinished prerequisites. Stable graph edges need their own persistent identity and cannot be inferred from that description.
- Release Stable calls in-repository reusable workflows for desktop shell, desktop OTA, cloud, and mobile. The desktop shell in turn has eight jobs. A graph can group the reusable call and let the user drill in. Reads need to distinguish workflow definitions, separate run IDs, and runtime jobs within matrices or reusable calls.

## Confirmed scope

- Keep the existing PR card header and its styling. Reuse the existing card, job statuses, steps, timing, failure details, forge links, and run actions.
- Show the same workflow graph and job details on wide and compact screens. An opened graph on a narrow surface gives access to the same nodes and interactions as the inline graph. Width is a property of the card, including in a narrow desktop pane.
- Keep checks without dependency data accessible. Avoid guessing dependencies, grouping by rendered names, or making read failures affect the existing CI watcher.

## Header summary

- The user chose one segment per workflow run when a card contains multiple workflows. A card with one workflow keeps the job-level segments. The existing header styling is used in both cases.

## Verification targets

- The three runs from PR #164 make a representative fixture. Check nested desktop jobs in an active state and all three workflows after completion. Include workflow runs with matching names and ungrouped checks.
- Inspect the rendered card, graph navigation, and existing job details at wide, narrow, and phone sizes. Check that selecting a job carries through opening and closing the graph.

## Implementation review

- A read-only integration probe against PR #164 matched all runtime jobs in the three workflow graphs, including the eight jobs in the desktop shell reusable call. The cold read took 2.4 seconds and ten requests. The warm read needed only the checks query.
- The first independent review reproduced stale red status on jobs superseded by a newer workflow run, optional graph data exceeding the PR row's status timeout, and an unauthorized definition read interfering with a subsequent authorized read. It also found that a last read can miss a late graph when the run has already ended. CLO-1332 owns the corrections before the integration gate.
