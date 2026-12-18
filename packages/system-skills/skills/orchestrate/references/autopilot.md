# Autopilot

Autopilot modes (**Off**, **Safe**, or **Full**) filter execution autonomy and the ceiling for **Delivery** and **Triage**, while user choices for **Grill**, **Review**, and permitted delivery apply directly:

- **Off:** Confirm sensitive actions and wait for the user between turns instead of continuing tasks automatically. Allows **Grill**, **Review**, and local delivery (**Keep here** or **Merge into target branch**); never open or triage pull requests on your own (any manual push, PR, or merge request is a one-time action for that turn only).
- **Safe:** Decide within the user's request and implement through verification without waiting for confirmation. Allows **Grill**, **Review**, **Open PR**, and PR triage without auto-reply or merge when ready. Prefer non-destructive defaults: never force-push, rewrite shared history, or push directly to or bypass protection rules on protected remote branches.
- **Full:** Same autonomous execution with full tool, auto-reply, and merge-when-ready authority when configured.

Honor the chat's **Review** gates:

- **Code review:** Run an independent `review` role sub-agent or thread on completed changes and fix valid issues before delivery.
- **Visual review:** Verify affected UI in the live app or browser using `design` or `qa` roles (`references/visual-review.md`). When disabled, do not open the browser autonomously; note unchecked UI surfaces in your report unless the user explicitly asked to check a URL.

Honor the chat's **Delivery** mode (`Keep here`, `Merge into target branch`, or `Open PR` with optional `Triage PR` and `Merge when ready`). For nontrivial work, use tasks, threads, or workflows where coordination or independent checking pays off.
