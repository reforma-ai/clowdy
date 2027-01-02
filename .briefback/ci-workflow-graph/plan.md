# CI workflow graphs

Feature: CLO-1331. Working branch: `next` in the coordinating chat checkout. See [research](research/index.md) for the PR #164 evidence and present CI behavior.

## Decisions

- Keep the existing header treatment. A card with several workflow runs shows one status segment per run, with an additional summary for independent checks if present. A card with one workflow uses the existing per-job summary.
- Pick a workflow to see its jobs and dependency graph. Reusable workflow calls can be opened to see their own jobs. Give the graph and existing job details the same data and selection at all widths. The compact list has an action to open the graph at the available workspace width.
- Preserve existing check polling, wake and retry behavior, failure information, and forge links. Where the provider does not supply dependency data, the list continues to show the checks. The graph only draws connections supported by a resolved workflow definition.

## Shared contract

`CiRun.workflows?: CiWorkflowRun[]` augments the existing flat `jobs` array. Each workflow run has an identity, display name, state, existing job IDs, optional provider URL, and optional graph. A graph is a list of `CiGraphNode` objects with a stable `id`, `name`, sibling `needs` node IDs, `jobIds` referring to `CiRun.jobs`, and optional reusable workflow `children`. Nodes with no graph-level job match can still represent a job defined in YAML. The existing job records carry timing, logs and current steps.

## Stages

- [x] CLO-1332. Expose workflow-run membership and dependency graph metadata on existing CI payloads. Verified on PR and push checks, explicitly followed runs, reusable workflows and unavailable definitions. Independent review passed. Delivered in `8d7bd9ed1`.
- [x] CLO-1333. Build grouped status segments and one responsive graph in the CI feature. Focused tests cover a three-run card, single-run segments, existing job details, snapshot updates, and the open graph during agent activity. The wide, narrow, and phone fixture renders were reviewed. Delivered in `bb88df847`.
- [x] CLO-1334. Independently reviewed the feature and checked wide, narrow, and phone fixtures. Updated the feature overview and changelog. The integrated test run on `bb88df847` passed the CI, protocol, desktop, and mobile checks. The full run finished with failures in unrelated daemon, app, web, and System Skills checks. Reproduced the System Skills, sampled ACP, worktree sidebar, and Git menu failures on `9bd9d7728` before this feature. The feature is present in the chat's local `next` branch.
