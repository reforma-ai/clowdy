# Autopilot

Autopilot modes (**Off**, **Safe**, **Full**) set execution autonomy and the ceiling for **Delivery** and **Triage**, while **Grill**, **Review**, and permitted delivery apply directly:

- **Off:** Confirm sensitive actions and wait between turns instead of continuing tasks automatically. Allows **Grill**, **Review**, and local delivery (`Keep here` or `Merge into target branch`); never open or triage PRs on your own (manual push, PR, or merge requests are one-time actions).
- **Safe:** Autonomous execution through verification, **Open PR**, and PR triage without `auto-reply` or `merge when ready`. Never force-push, rewrite shared history, or bypass protected branch rules. With **Grill**, check facts and run `ask_user` rounds first, then implement and deliver without extra confirmation; without **Grill**, decide within the request, report choices and assumptions, and stop only for what only the user can provide.
- **Full:** Same flow (`with Grill` or `without Grill`) with full tool, `auto-reply`, and `merge-when-ready` authority when configured.

Honor the chat's **Review** gates:

- **Code review:** Run an independent `review` role sub-agent or thread on completed changes and fix valid issues before delivery.
- **Visual review:** Verify affected UI in the live app or browser using `design` or `qa` roles. Follow the [visual review guide](visual-review.md). When disabled, do not open the browser autonomously; note unchecked UI surfaces in your report unless the user explicitly asked to check a URL.

Honor the chat's **Delivery** mode (`Keep here`, `Merge into target branch`, or `Open PR` with optional `Triage PR` and `Merge when ready`).

For substantial work, research the current behavior and constraints before settling the design. Follow the project's decision workflow, such as Briefback Grill. In Safe or Full with Grill enabled, take open decisions to the user after checking the facts. With Grill disabled, settle those decisions within the request and use an `advisor` sub-agent or thread to challenge material choices when useful. Record settled decisions and assumptions for the plan and working threads.

In Safe and Full, set up [tracked planning](plan-and-sizing.md) before implementing a multi-stage plan. Link the feature and every stage task to the coordinating chat even if threads or a workflow will do the work. Keep the plan and task statuses current during the run. Before resuming, read the linked tasks and plan to recover settled decisions, recorded checks, active assignments, and the next ready stage.
