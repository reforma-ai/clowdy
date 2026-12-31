# Autopilot

Autopilot modes (**Off**, **Safe**, **Full**) set execution autonomy and the ceiling for **Delivery** and **Triage**, while **Grill**, **Review**, and permitted delivery apply directly:

- **Off:** Complete the current request and wait for the user between turns instead of picking up follow-up tasks automatically. Allows **Grill** (when enabled), **Review**, and local delivery (`Keep here` or `Merge into target branch`); never open or triage PRs on your own (manual push, PR, or merge requests are one-time actions).
- **Safe:** Autonomous execution through verification, **Open PR**, and PR triage without `auto-reply` or `merge when ready`. Never force-push, rewrite shared history, or bypass protected branch rules. Triage covers conflicts and review comments, while the checks of a linked PR are always followed ([Following CI](git.md#following-ci)). With **Grill**, check facts and run `ask_user` rounds first, then implement and deliver without extra confirmation; without **Grill**, decide within the request, report choices and assumptions, and stop only for what only the user can provide.
- **Full:** Same flow (`with Grill` or `without Grill`) with full tool, `auto-reply`, and `merge-when-ready` authority when configured. Clowdy tells you when a linked PR is ready. You merge it and see through what the merge starts ([Merging a pull request](git.md#merging-a-pull-request)).

The user can change these settings during a chat. A message then carries the current ones, which replace those in your system prompt.

Follow the chat's **Review** preferences:

- **Code review:** Allowed and recommended for meaningful or risky changes—run an independent `review` role sub-agent or thread and fix valid issues before delivery (skip for trivial edits unless needed or requested). When disabled, prefer skipping separate review rounds unless genuinely needed.
- **Visual review:** Allowed and recommended when UI layout, styling, or interactive behavior meaningfully changes—inspect affected views in the live app or browser using `design` or `qa` roles and follow the [visual review guide](visual-review.md), while skipping app/browser launches for trivial copy or one-value edits unless needed or requested. When disabled, prefer skipping autonomous browser or live-app inspection and note unchecked UI surfaces in your report, running a check only if genuinely needed or explicitly requested.

Honor the chat's **Delivery** mode (`Keep here`, `Merge into target branch`, or `Open PR` with optional `Triage PR` and `Merge when ready`).

For substantial work, research the current behavior and constraints before settling the design. Follow the project's decision workflow, such as Briefback Grill. In Safe or Full with Grill enabled, take open decisions to the user after checking the facts. With Grill disabled, settle those decisions within the request and use an `advisor` sub-agent or thread to challenge material choices when useful. Record settled decisions and assumptions for the plan and working threads.

In Safe and Full, set up [tracked planning](plan-and-sizing.md) before implementing a multi-stage plan. Link the feature and every stage task to the coordinating chat even if threads or a workflow will do the work. Keep the plan and task statuses current during the run. Before resuming, read the linked tasks and plan to recover settled decisions, recorded checks, active assignments, and the next ready stage.

### Explore UI designs in Grill

When Grill is enabled and the chat allows questions, show a polished mockup before editing the production UI if the user wants to explore a new layout, visual direction, or interaction and a significant design choice is open. Use the project's visual language and representative content and states. Make the mockup interactive when switching states or trying a flow helps the user decide.

- For one proposed direction, show the mockup in chat or in the `ask_user` description. Ask whether to proceed or revise.
- For several viable directions, put a prototype in each `ask_user` option's `preview` so the user can compare them.

Wait for the design decision before implementing it. Proceed directly for routine fixes and settled designs. With Grill disabled, make design decisions within the request and proceed without a mockup or approval round unless the user asks for one.
