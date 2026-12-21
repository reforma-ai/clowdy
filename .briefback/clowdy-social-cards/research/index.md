# Competitive research for Clowdy’s social cards

Primary sources checked on December 21, 2026.

## Question and scope

What do nearby agent workspaces show or explain more clearly than the Clowdy carousel, and which angles are already supported in Clowdy? The comparison includes bb at getbb.app, Orca at orca.dev, Caveman Code Desktop, Claude Code, Codex, and Obvious. Conductor and cmux round out the comparison because they demonstrate two specific jobs already in the draft, setting up a runnable worktree and finding the agent that needs attention.

## Takeaway

Use one Car Rental change to show the input, the running app, the check and the delivery decision. Add a card where the saved dev command opens the actual feature checkout’s app next to the chat. Rewrite the Git card to show a specific check result and the next shipping action. Bring the agent-attention card forward. Delegation, cross-provider chat continuity and durable tasks already have strong slots. Give each one an observable outcome instead of adding more orchestration headlines.

## Ranked editorial moves

| Rank | Move | Candidate headline | What to show |
| --- | --- | --- | --- |
| 1 | Add a dev-server card beside 19, using the same Car Rental checkout | Run the app from this branch | The saved command in Info and the resulting live app beside its chat |
| 2 | Rewrite 18 to show verification and delivery | See what passed. Open the PR. | A real successful check from the same change, followed by the Changes panel and Create PR |
| 3 | Rewrite 02 to show the tools that follow the checkout | Open the branch. The tools are right there. | Two checkouts with different open panels and a terminal rooted in the feature checkout |
| 4 | Promote 16 near the first parallel work, or use it to introduce 12 | Jump to the agent waiting for you | An activity item opening the precise chat and interactive question |
| 5 | Keep 06 and show the receiving agent acting on the task | Hand off the task with the evidence | The task’s next step, linked spec and check result, then a fresh chat started for it |
| 6 | Make 03 the setup step for the live-app story | Start with a runnable checkout | Configured local file copy and dependency install before the branch’s preview opens |
| 7 | Give 15 a separate follow-up with a concrete repeated job | Run the same review next time | A reusable workflow that fans out review by area and keeps finished results on daemon restart |
| 8 | Strengthen 11 or 23 with the account and privacy facts | Use the agent accounts you already have | Agent picker, then the closing line about no extra Clowdy subscription |
| 9 | Keep 21 as a preview-focused follow-up | Your laptop can close. The job can keep running. | The remote Linux machine badge, then the same chat and checkout after reconnect |

## Topic pages

- [The checkout, the command and the running app](checkout-and-live-preview.md) covers bb, Orca, Conductor and Codex, with the Clowdy tool and browser scopes.
- [Verification and pull request delivery](verification-and-delivery.md) covers Obvious, Caveman Code Desktop, Claude Code and Codex, and separates the current Clowdy review surfaces from roadmap work.
- [Parallel work, handoff and ownership](parallel-work-and-ownership.md) covers attention, task context, workflows, existing accounts and remote execution.

## Sources and limits

Clowdy evidence comes from the draft, product documentation and source paths checked in checkout `ca0541e1c`. Demo captures, runtime behavior and availability in the latest binary are unchecked. [Carousel draft](../storyboard.md), [README](../../../README.md), [feature changelog](../../../CHANGELOG.md)

All six named products had accessible primary sources. Orca here is the agent IDE, the Caveman product here is Code Desktop, and Conductor is the desktop product at conductor.build. Other same-name projects and secondary roundups are outside the comparison. Caveman’s public download page offers macOS and web access and labels Windows as forthcoming, while its desktop documentation describes a broader build target. The comparison leaves Caveman platform availability open. [Caveman download](https://caveman.so/download), [Caveman desktop documentation](https://github.com/caveman-ai/caveman-code/blob/main/docs/desktop.mdx)

Before publishing, verify a continuous Car Rental example. Which checkout can demonstrate a visual change, a real focused check and an authentic pull request? If the demo can only show the Changes panel, use a Git-only headline and save the evidence-and-delivery story for a complete capture. Check the release that will be downloadable when the cards go live.
