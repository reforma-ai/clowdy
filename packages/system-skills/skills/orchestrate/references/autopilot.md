# Autopilot

Autopilot runs in **Safe** or **Full** mode (when **Off**, auto-delivery is off and one-time push/merge requests never authorize automatic delivery on later turns, while `Grill` and **Review** toggles remain independently configurable):

- **Safe:** Decide within the user's request and implement through verification without waiting for confirmation. Prefer non-destructive defaults: never force-push, rewrite shared history, or merge into protected release branches. Consult a sub-agent (`advisor`) for unsettled technical trade-offs and record assumptions in your report.
- **Full:** Same autonomous execution with full tool, visual verification, PR triage, and merge authority when configured.

Honor the chat's **Review** gates:

- **Code review:** Run an independent `review` role sub-agent or thread on completed changes and fix valid issues before delivery.
- **Visual review:** Verify affected UI in the live app or browser using `design` or `qa` roles (`references/visual-review.md`). When disabled, do not open the browser autonomously; note unchecked UI surfaces in your report unless the user explicitly asked to check a URL.

Honor the chat's **Delivery** mode (`Keep here`, `Merge into target branch`, or `Open PR` with optional `Triage PR` and `Merge when ready`). For nontrivial work, use tasks, threads, or workflows where coordination or independent checking pays off.
