# Verification and pull request delivery

Primary sources checked on December 21, 2026.

## What peers foreground

- **Obvious** repeats a single example in its public material. A short feature request becomes a work order with measurable acceptance conditions. The example returns with before-and-after views, a focused test list and a decision to approve. Its artifacts page pairs the visual proof with a specific defect found during review. The editorial move is to show a recognizable request, the evidence a reviewer can inspect and who makes the decision. [Obvious home](https://obvious.ai/), [Obvious artifacts](https://www.obvious.ai/artifacts), [Key Concepts](https://help.obvious.ai/getting-started/key-concepts)
- **Caveman Code Desktop** makes the act of reviewing a result the headline. Its Guided Review documentation shows a reading order around behavior changes, inline agent commentary, product decisions and CI checks. Its repo also leads with two agents attempting the same fix in separate worktrees, two diffs and a way to restore a turn checkpoint. [Caveman Guided Review](https://docs.caveman.so/code/review-and-workflows), [Caveman Code repository](https://github.com/caveman-ai/caveman-code)
- **Claude Code Desktop** connects its local diff to a pull request and visible CI state. Its docs show opt-in auto-fix behavior and GitHub auto-merge, each with conditions. The useful technique is to show an explicit decision in the delivery flow and name what the automation handles. [Claude Code Desktop, Monitor pull request status](https://code.claude.com/docs/en/desktop#monitor-pull-request-status)
- **Codex** shows a PR’s description, changes, comments and checks in its Code Review plugin and treats visual proof of a change as a separate capture step. The official docs mark GitLab support in that plugin as preview. [OpenAI’s code review documentation](https://learn.chatgpt.com/docs/code-review?surface=app), [Codex app introduction](https://openai.com/index/introducing-the-codex-app/)
- **cmux** shows a smaller version of the same story. Its landing example puts one request, one named verification and the opened PR in a chat-sized space. The Clowdy card can use that scale even when the evidence spans two crops. [cmux](https://cmux.com/)

## What Clowdy supports

- A chat shows command activity and expandable results. A task can hold a completion criterion, references, linked chats and a recorded verification result. The user can inspect the running app and attach a screenshot or annotation. A check result should name the real command or behavior verified and link to the relevant task or chat. These are existing places to see the evidence. [README, One goal. A whole team of agents](../../../README.md#one-goal-a-whole-team-of-agents), [README, Task-driven agent orchestration](../../../README.md#task-driven-agent-orchestration), [README, Your entire project, within reach](../../../README.md#your-entire-project-within-reach)
- Changes shows diffs and commits. Clowdy documents preparing commit or PR text, creating a GitHub PR, and viewing status and creating a GitLab MR for GitLab.com or authenticated self-managed hosts. The native paths use the configured Git host and its authentication. A local branch merge from Changes and merging a hosted PR are different operations. A screenshot of a local merge supports a local merge headline. [README, Git, without the busywork](../../../README.md#git-without-the-busywork), [changelog, December 10](../../../CHANGELOG.md#2026-12-10), [Create Pull Request UI](../../../packages/app/src/features/changes/CreatePullRequest.tsx#L57), [native Git host paths](../../../apps/daemon/src/git/nativeCreatePullRequest.ts#L56)
- The integrated Changes surface and configurable agent delivery are separate claims. Copilot can open a PR and address feedback if enabled, with the merge decision left to the user. Autopilot can reply and merge when enabled and when checks and review rules allow. The daemon reads check and review state for triage. The README lists a dedicated agent-powered review view for discovering open PRs and inspecting independent findings alongside the code under the roadmap. An independently delegated reviewer and a normal Changes diff already exist and can be shown. [README, Better decisions, better software](../../../README.md#better-decisions-better-software), [README, What’s next](../../../README.md#whats-next--the-bigger-vision), [Git host triage](../../../apps/daemon/src/git/pullRequestTriage.ts#L150)

## Editorial moves

**2. Rewrite 18 as “See what passed. Open the PR.”**

“Check the result in the agent’s chat, then review the diff and open a pull request from Changes.” Carry the same Car Rental change across three moments.

1. **Input** — show the request or task criterion once, on the task or question card. An example capture brief is “Keep the price visible on a narrow booking screen.”
2. **Check** — show the actual narrow viewport after the fix and one real, readable verification result, such as the check of that viewport recorded by the reviewer. Use a short excerpt of the reviewer’s chat, a terminal result or a task comment. Any fixture wording should describe the demo as a demo.
3. **Delivery** — show the relevant diff and GitHub Create PR action. If the screenshot shows a local branch merge instead, use “Review the diff. Merge the branch.” A second example can show a self-managed GitLab merge request.

Use carousel sequence, crops or a small caption to join evidence from chat, task and Changes. Keep screenshots faithful to their actual surfaces. A combined evidence panel, automatic collection of recordings and traces, a numbered diff walkthrough and per-turn rollback belong to peer positioning in these sources. A managed branch stash is documented, with a different job from turn rollback.

**14 can say “Choose who gets to merge.”**

Use one setting and one concrete workflow. “Let Copilot open the pull request and handle feedback. Keep the merge decision for yourself.” Add the opt-in condition in supporting copy or the caption. That is more legible than displaying every mode and every policy together.
