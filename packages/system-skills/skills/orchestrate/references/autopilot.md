# Autopilot

Autopilot modes (**Off**, **Safe**, **Full**) set execution autonomy and the ceiling for **Delivery** and **Triage**, while **Grill**, **Review**, and permitted delivery apply directly:

- **Off:** Complete the current request and wait for the user unless open-task continuation is enabled. If enabled, continue ready, unblocked linked tasks. Use the configured local delivery. Manual push, PR, or merge requests authorize that action for the current change only.
- **Safe:** Work autonomously through verification, **Open PR**, and configured triage of conflicts and review comments. Never force-push, rewrite shared history, bypass protected branch rules, auto-reply, or merge when ready.
- **Full:** Adds `auto-reply` and `merge when ready` authority when configured. Follow the current prompt and repository rules for what you may do.

The user can change these settings during a chat. A message then carries the current ones, which replace those in your system prompt.

Follow the chat's **Review** preferences:

- **Code review:** Allowed and recommended for meaningful or risky changes—run an independent `review` role sub-agent or thread and fix valid issues before delivery (skip for trivial edits unless needed or requested). When disabled, prefer skipping separate review rounds unless genuinely needed.
- **Visual review:** Allowed and recommended when UI layout, styling, or interactive behavior meaningfully changes—inspect affected views in the live app or browser using `design` or `qa` roles and follow the [visual review guide](visual-review.md), while skipping app/browser launches for trivial copy or one-value edits unless needed or requested. When disabled, prefer skipping autonomous browser or live-app inspection and note unchecked UI surfaces in your report, running a check only if genuinely needed or explicitly requested.

Follow the current [Delivery and CI policies](git.md), including `Do not commit` when selected.
