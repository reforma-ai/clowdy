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
| 9 | First version triggers: Manual, Schedule, Task matches conditions, GitHub PR, GitLab MR, Slack | Webhook and "another automation finished" follow later |
| 10 | GitHub, GitLab and Slack are integration modules outside the automation core. Adding a similar one later (Bitbucket, Telegram) must not change the core | The same contract should carry inbound answers to a waiting agent (decision 8) |
| 11 | Integrations are written by us as separate packages in this repository and ship with our releases | No third-party code runs in Cloud |
| 12 | AI roles belong to the Organization only, with no personal list beside it. The user's current Thread roles move to their Personal organization | Without an account, roles stay on the device and there are no automations. Proposed: a team Organization starts with the built-in roles and can copy others. Limits and model usage on the Delegation page do not move |
| 13 | A PR or MR is reviewed automatically once. Another review starts from a button or by tagging the agent in the PR. New commits alone start nothing. Tagging is its own trigger | The same kind of event fits Slack. Proposed: only people with write access to the repository can start work by tagging |
| 14 | An automation can have several triggers, and any one of them starts it (OR). They share the chat of the task or PR, and the agent is told which trigger fired | Replaces the draft's single trigger |
| 15 | Each Agent step chooses: a new chat, or continue the chat of the previous Agent step. All steps share one worktree | Proposed default: new chat |
| 16 | By default an unattended agent may do anything the device's user can, like a Script step | Questions of substance still go through "needs a person" |
| 17 | The trigger setting "Who can start" offers the team, chosen people, or anyone. The team means people who can already push to the repository, or full members of the Slack workspace (no guests, no outside people). It covers the PR author and the person who tags the agent | Proposed default: the team. For an outsider's PR a team member tags the agent or presses the button. "Anyone" needs a clear warning: a Script that runs tests executes the outsider's code on the device, and nothing isolates it |
| 18 | The automation shows its work settings open in its own form, with no Safe or Full switch: whether the agent asks about important decisions, tests, reviews, and where the result goes. For the agent this is a separate "automation" mode with its own instructions | Reuse the existing policy fields underneath. Questions never answer themselves on a timer |
| 19 | The screens in `mockup.html` are accepted as concepts | The entry point was unclear to the user and is still open |

## Still open

- The entity name. "Workflow" is taken by agent-authored workflows, so "Automation" is proposed and the user already uses that word
- The entry point. Proposed: an Automations row under New chat in the Space sidebar, which opens the section in place of the chat. The count is the runs waiting for a person
- Defaults for an offline device. The draft already settles the behavior: retry, then fail with the reason
- Outsiders' PRs. A "read and comment only" agent was proposed and is withdrawn: it cannot be enforced today (see research). Proposed instead: no automatic start for outsiders and no "anyone" option until runs can be isolated, which would change decision 17. A team member's tag or button starts the run with full permissions after a warning
