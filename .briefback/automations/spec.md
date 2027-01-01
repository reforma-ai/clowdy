# Automations: specification

Feature task `CLO-1347`. Based on the user's draft, [settled decisions](decisions.md) (numbers in parentheses) and [research](research/index.md). Screens: [mockup](mockup.html), entry point: [footer](images/footer.png). Items marked **Default** were chosen while writing and can be changed by the user.

## Outcome

An Organization describes work once, and agents do it when something happens: at a time, when a task fits conditions, when a pull request opens, or when someone tags the agent. People see every run, answer questions when asked, and take over any chat.

The name is **Automation**. "Workflow" stays the name of agent-authored scripts.

## Entities

- **Automation** belongs to a Space: name, description, on or off, triggers, environment, steps, work settings.
- **Run** is one execution. It keeps a snapshot of the automation as it was at the start, the trigger data, the state of each step, results, log references, chats and errors. Editing an automation affects only later runs.
- **Subject** is what a run is about: a task, a PR or MR, a Slack thread, or the automation itself for a schedule and a manual start. It decides which chat is "the same" (2).

Cloud owns automations, runs and triggers. The device owns worktrees, transcripts and full logs. Without an account there are no automations.

## Triggers

An automation has one or more triggers, any of which starts it (14). The agent is told which one fired.

| Trigger | Starts when |
| --- | --- |
| Manual | A person presses Run |
| Schedule | Once, every N minutes or hours, or on chosen days at a time, in the automation's time zone |
| Task | A task goes from not fitting the conditions to fitting them, whoever changed it. Conditions: status, labels, priority, assignees (any of) |
| GitHub, GitLab | A PR or MR starts fitting the conditions (state, draft, base branch, labels), once per PR (13), or the agent is tagged in it |
| Slack | The bot is mentioned, or a message arrives in a chosen channel |

- Turning a task trigger on or changing its conditions does not start work on tasks that already fit. **Default**
- One event starts an automation at most once, also when the service delivers it twice.
- A daylight saving change neither skips nor doubles a daily run.
- **Who can start** (17, 21): the team, chosen people, or anyone. It applies to the PR author and to whoever tags the agent or writes in Slack. The team is checked with the service when the event arrives. If the check cannot be made, the run does not start and the reason is shown. Choosing "anyone" shows a warning that a stranger's text and code reach an agent with full access to the device. A run carries the trust of whoever started it, and so does everything it creates: a PR opened by a run that an outsider started is an outsider's PR. Tags written by Clowdy's own accounts start nothing. **Default**
- Loops: changes made by a run never start the same automation on the same subject, and a chain of runs stops at depth 5. **Default**

## Environment

Set once for the automation: device, folder, existing checkout or new worktree, and the linked chat setting (1).

| Chat | While the previous run for the subject is active |
| --- | --- |
| Same | The previous run is cancelled, then the new one continues its chat and worktree |
| New | Run alongside, or cancel the previous one |

- The new run starts only after the previous one has really stopped.
- If a same-chat run is waiting for a person, a new trigger for its subject replaces it in the same chat, so the agent keeps its memory.
- If the chat was archived or removed, the ordinary worktree rule applies.
- Only devices open to automations can be chosen. Access is checked again at every start. Losing it during a run stops the run on the device and fails it with the reason. The stop is delivered even though access is gone.
- A PR run works on the PR's own commit. It is recorded in the run and updated before a chat continues. Local changes that block the update make the run fail with the reason instead of being lost. A PR from a fork may not accept pushes, so its result can only be comments.
- At most 3 runs of one automation work at once, and the rest wait in line. Device and provider limits still apply. **Default**
- A device that is offline is retried for up to 1 hour, then the run fails with the reason. Several missed times of one schedule produce one run. **Default**

## Steps

Steps run in order, and the next one starts only after success. A step can also return work or wait for approval (below).

**Script** runs in the run's folder with the rights of the daemon's user. Exit code 0 is success. It reads the context from a JSON file named in `CLOWDY_CONTEXT` and may write its result as JSON to the file named in `CLOWDY_OUTPUT`.

**Agent** starts an ordinary Clowdy chat with the instruction, the context and a neutral orchestrator, which calls the roles it needs. AI assignees of the task arrive as the team, not as one merged prompt. The step chooses a new chat (**Default**) or the previous Agent step's chat (15).

An Agent step ends with an explicit report (7): success, failure or needs a person, with a summary and optional data. Without one there is a single reminder, then the step fails.

**Context** has separate parts: `run`, `trigger`, `subject` and `steps.<id>.result`. A result is limited to 256 KB and stays on the device for later steps, and Cloud keeps a short copy. Larger output is passed as a path. Text from outside services is marked as data, not instructions. This lowers the risk of prompt injection and does not remove it.

**Retry.** Attempts and delay are set per step. Agent steps retry temporary failures twice in the same chat. Scripts do not retry unless asked, because they may repeat side effects. **Default**

**Return to an earlier step** (23). "If it fails" is set per step: stop the run (**Default**), or return to a chosen earlier Agent step.

- It applies when an Agent step reports failure or a Script exits with an error after its own retries. A lost connection, a provider error or a time limit is not a reason to return.
- The earlier step continues in its own chat and worktree with the reason: the report's summary, or the exit code and the end of the output. The steps after it then run again in order.
- At most 3 returns per step in one run, then the run fails with the last reason. Retry by a person starts the count again. **Default**
- Every pass is kept in the run. Context holds the latest results.

**Approval** (24). A step other than the last can require approval before the next one. It is off by default.

- The run waits the same way as for an answer and shows the step's summary and checks. Choices: approve, send back with a comment, cancel the run.
- Sending back continues that Agent step in its chat with the comment. After a Script it continues the nearest earlier Agent step, and is not offered when there is none. It does not count as a return.
- Anyone with access to the Space can approve, and the first decision wins. An agent cannot: Cloud refuses a decision from an agent's session. A replaced run's request no longer accepts one. **Default**

**Time limits.** 30 minutes for a Script and 6 hours of work for an Agent step, both editable. Waiting for a person does not count. **Default**

## Work settings

Shown open in the form, with no Safe or Full switch (18): ask about important decisions, run tests, independent review, and where the result goes (pull request, branch, merge, comments, or nothing). Agents get their own "automation" mode instructions. Permissions are full by default (16).

**Delivery.** The default is a pull request. Clowdy merges only when an admin chose merge for that automation (28). The last Agent step delivers, so nothing is published before earlier checks pass and approvals are given. **Default**

Commits carry the name of the Automations account. Push, pull requests, merges and comments go through the Organization's connected GitHub or GitLab. When an automation is saved, Clowdy checks that the chosen delivery is possible and says what is missing.

## Proof of checks

Each Agent step reports what it checked (25): what, how, and whether it passed, failed or was not checked, with screenshots for visible changes.

- The run shows the list. A pull request gets a Checks section that Clowdy writes from the reports and keeps current.
- The instructions ask the agent to check a feature the way people use it, and to name what was not checked.
- Checks by an agent are marked as its own report. A Script's exit code is shown as a fact.
- When tests are on and a report lists no checks, the one reminder asks for them. If there are still none, the run says that nothing was checked. **Default**
- Cloud keeps up to 10 screenshots per step with the run, within the Organization's file limit. Pull requests link to the run instead of embedding them, since private images cannot be shown there. **Default**

## Cost

Each step and run shows tokens, and cost when the agent reports it (27). Threads and sub-agents count, and so do repeated passes. Cost is what the work would cost at API prices, not what a subscription charges, and the run says so. If only some agents reported a cost, the figure is marked incomplete. It uses the numbers of the Usage page, so the two agree.

## Needs a person

1. The agent reports that it needs a person, attaches questions with options, and its turn ends. Nothing stays running, so the answer can come days later and survives restarts.
2. The run shows **Waiting for answer**. A task moves to a **Waiting** column before Review. Space members can be notified.
3. Anyone with access to the Space answers in the task or in the chat. The first answer wins.
4. The answer becomes a message in that chat. The agent continues with its memory and worktree, and the task returns to In progress.

**One list of everything that waits** (26). Questions, approvals and failed runs of all Spaces appear in the existing "Waiting for you" list beside chats, on the computer and on the phone. Each row says what the run waits for and since when, and opens the place to answer. The data comes from Cloud, so the list works while the device is offline. An answer given then is delivered when the device returns.

Answers go through one inbound path, so an integration can deliver them later without changing the core (8). The first version accepts them only in Clowdy.

Clowdy moves the task to In progress at the start, to Waiting for a question or a failed run, and back. Review and Done are set by the agent or a Script. **Default**

## Runs

States: queued, preparing, running, waiting for a person, retrying, succeeded, failed, cancelled.

- **Retry step** continues the same run from the failed step with its snapshot, worktree, chats and earlier results.
- **Run again** makes a new run with the original trigger data and the current automation.
- After a restart of Cloud or the device, a run continues or fails with a reason. It never disappears and never runs twice unnoticed. A device asks Cloud before it starts work that waited for a connection, so a start that Cloud has given up on never runs late.
- Runs are kept for 90 days and logs on the device for 30. **Default**

## Access

- Admins of the Organization create, edit, turn on and delete automations and connect services (5). Connecting a GitHub installation requires proof that the admin controls it.
- Everyone with access to the Space sees runs and chats, starts, cancels, retries, answers and writes in the chats.
- Access to automation chats is separate from access to the device. It gives no terminal, files or other chats. Still, whoever writes in such a chat directs an agent with full rights on that device, and the device's settings say so.
- Runs act as the Automations account (3). In a Personal organization they act as its only member.
- Opening a chat or a full log needs the device online, since transcripts stay there. Run history stays visible.
- The chosen device's provider accounts and limits are used. The form says so.

## AI roles and assignees

- Roles belong to the Organization, and there is no personal list (12). Usage limits are split from roles and stay where they are. Current Thread roles move to the Personal organization. A team Organization starts with the built-in roles and can copy from another.
- A role can be allowed as a task assignee. The Default role never is.
- A task has several assignees, people and roles in one list (6).

## Integrations

GitHub, GitLab and Slack are separate packages behind one contract (10, 11). The automation core has no code that names a service. A module describes:

- **Connection**: how to connect, what to store and how to check that it works
- **Events**: how to verify, identify and read an incoming event
- **Conditions**: the fields a trigger can filter by, from which the form is drawn
- **Subject**: which PR or thread an event belongs to
- **People**: whether a person is on the team
- **Replies**: how to post a result, and later how to receive an answer

Connection secrets are encrypted in Cloud and never leave it. A device receives only short-lived access to one repository for its own Git operation, and it never reaches a log or an agent.

## Ready automations

Three ready automations are offered on the empty screen and when adding a new one (22). Choosing one opens the ordinary form already filled in. The admin picks the device and folder and turns it on. It is a copy, so later changes to ours do not touch it.

| Ready automation | Starts | Steps | Result |
| --- | --- | --- | --- |
| Fix a bug | A task in To do with a chosen label | Fix, then an independent check in a new chat that returns work to Fix | Pull request |
| Review a PR | A PR or MR from the team opens, or the agent is tagged | Review | Comments |
| Scheduled upkeep | Weekly | Update dependencies and repair what broke, then an independent check that returns work | Pull request |

Each appears once its trigger exists. None of them merges, and approval is off. **Default**

## Interface

- **Entry**: a labeled button at the left of the bar under the chat list, with the number of runs waiting for a person (20). On a phone it is in the same bar.
- **Runs**: the main screen. Active runs first, then history, with filters by automation and state.
- **Run**: steps and sub-agents on the left, the chat or the log on the right.
- **Configure**: the list of automations and one open form for each.
- Automation chats are ordinary chats and never appear in the main chat list (4).

## Not in the first version

Several Cloud processes for one database: the first version supports one, as device connections do today. Webhook and "another automation finished" triggers, answers from outside services, isolation of runs, branches, parallel steps and loops other than a return, a visual editor, user-made templates, merge rules by risk, learning from corrections, a statistics dashboard, spending limits, and distribution of secrets to devices.
