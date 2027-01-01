# Autopilot

Autopilot modes (**Off**, **Safe**, **Full**) set execution autonomy and the ceiling for **Delivery** and **Triage**, while **Grill**, **Testing**, **Review**, and permitted delivery from the current prompt apply directly:

- **Off:** Complete the current request and wait for the user unless open-task continuation is enabled (if enabled, continue ready, unblocked linked tasks). Use the configured local delivery; manual push, PR, or merge requests apply once to that change only.
- **Safe:** Work autonomously through verification, **Open PR**, and configured triage of conflicts and review comments. Never force-push, rewrite shared history, bypass protected branch rules, auto-reply, or merge when ready.
- **Full:** Adds `auto-reply` and `merge when ready` authority when configured, within repository rules.

Settings can change mid-chat: a later message carrying updated settings replaces those in the system prompt. Follow [visual review](visual-review.md) when visual review is enabled for meaningful UI changes, and [git](git.md) for Delivery and CI rules (including `Do not commit`).
