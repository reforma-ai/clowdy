# Automations: settled decisions

Answers the user gave while challenging the draft specification. Anything not listed here is still open. Facts behind them: `research/index.md`.

| # | Decision | Notes |
| --- | --- | --- |
| 1 | Where a run works and what happens on overlap is one linked setting of the automation. **New chat**: start another run alongside, or cancel the previous one. **Same chat**: cancel the previous run and write in that chat, since two runs cannot share a chat | Replaces "one active run per workflow". The draft's Queue and Skip policies were not part of the answer |
| 2 | Same chat means one chat per task or PR. A schedule has a single chat | Different tasks and PRs run in parallel. New commits to a PR continue in its own chat |
| 3 | A run acts as the Organization's Automations account. Everyone with access to the Space sees the run and its chats | The account cannot run work today, and its chats need a new visibility rule. Personal organizations have no such account |
| 4 | Automation chats have their own list inside the Space's Automations section and never appear in the main workspace list | |
| 5 | Only Organization admins create and edit automations | Editing a Script is arbitrary code on a shared device. Starting, cancelling and rerunning by every Space member was proposed with this question and not objected to |
| 6 | A task has several assignees: people and AI roles in one list | Today it has one, always a user. Compatibility with older app versions is not needed: the user is the only user for now |
| 7 | An Agent step reports its outcome explicitly: success, failure or needs a person, with a summary and data for later steps. No report: one reminder, then the step fails | |
| 8 | "Needs a person" ends the agent's turn instead of holding it. The run waits, the task moves to its own board column before Review, and the questions show in the task and in the chat. An answer is a message into that task's or PR's chat: the agent resumes with its memory and worktree | First version: answers only inside Clowdy. Design the answer as an extensible inbound channel, so Slack, GitHub and others can later use the same path |

## Not confirmed

- **Triggers of the first version**: Manual, Schedule, Task matches conditions, GitHub PR. The question timed out and took the recommended options, so the user has not chosen this. It contradicts the draft, which makes GitLab mandatory in the first version. GitLab, Webhook, another automation finishing and Slack would follow.

## Still open

- The entity name: "Workflow" is taken by agent-authored workflows
- Whether AI roles move to the Organization completely, and what Personal organizations and people without an account get
- When a PR is reviewed again after new commits
- What happens when the device is offline at the due time
- Same chat when an automation has several Agent steps
- What an unattended agent may do without an approval
