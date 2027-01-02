# Automations: specification

Feature task `CLO-1347`. Based on the user's draft, [settled decisions](decisions.md) (numbers in parentheses) and [research](research/index.md). Screens: [graph, run and editing by chat](mockup-graph.html), [lists and board](mockup.html), entry point: [footer](images/footer.png). The document, commands and skill for agents: [format](format.md). Items marked **Default** were chosen while writing and can be changed by the user.

## Outcome

An Organization describes work once, and agents do it when something happens: at a time, when a task fits conditions, when a pull request opens, or when someone tags the agent. People see every run, answer questions when asked, and take over any chat.

The name is **Automation**. "Workflow" stays the name of agent-authored scripts.

## Entities

- **Automation** belongs to a Space: name, description, on or off, verified or not, triggers, environment, steps, work settings.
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
- A device that is offline when a run should start is retried for up to 1 hour, then the run fails with the reason. This does not apply to a run that already waited for a person. Several missed times of one schedule produce one run. **Default**

### Is the device ready

When a device is chosen, its form shows either "Ready" or what is missing and who can fix it (51). The same check runs before every run, and a failed one names the reason.

| Needed | Today | Who fixes it |
| --- | --- | --- |
| It belongs to the Organization and is open to automations | Exists: Organization settings, Devices. New devices start in this mode | An admin |
| It is online and allows remote access | Exists | The owner of the device |
| The agents of the flow are installed and signed in | Known to the device. Cloud and an admin who is not the owner cannot see it | The owner of the device |
| The project is there | Cloned by itself on the first use. The way in for the account is missing | Nobody, or the owner when a repository asks for access |
| Git can push and open a PR | Not checked anywhere | The owner of the device |

- Runs use the device as it is: its AI subscriptions and its GitHub account. The form names both, since PRs come from that account. Commits carry the name Automations. Where the GitHub connection of the Organization is allowed for the repository, Git and pull requests go through it instead, with nobody signed in on the device ([GitHub access](github-access.md)).
- The check changes nothing on the device and sends no secrets to Cloud, only yes, no or unknown with a reason.
- In a Personal organization the device is the person's own, and the same check applies.

## Flow

Clowdy gives simple blocks, and agents do the thinking (45). There are four:

- **Agent**: start an agent with an instruction
- **Script**: run a command
- **In order**: one after another
- **At the same time**: two to five lanes, each one step or a chain of steps, and wait for all

Everything else is written in words in an agent's instruction: how to choose a path, what to send back, how many rounds of review to do, when to ask a person, what to check, when to open a PR. Agents use what chats can do already. Nothing in the engine knows what a review or an approval is.

**Agent** has an instruction, a role, and a place for its chat (46):

| Chat | Means |
| --- | --- |
| Own | A root chat of the run. The first agent is always one, and there may be more |
| Thread | A thread under an agent that started earlier in the flow. It reports to that agent when it stops, as every thread does today |
| Continue | The next message in the chat of an earlier agent, which keeps its memory |

- The agent gets the task, what fired the run, the list of steps, and short results of the steps before it. Text from outside services is marked as data, not instructions, which lowers the risk of prompt injection and does not remove it.
- It may do the work itself or start threads, sub-agents and workflows as in any chat. Today's depth limit of three levels applies.
- Roles assigned to a task arrive as the team it can use.

**Script** runs with the rights of the daemon's user, and exit code 0 is success. The context is in a JSON file named in `CLOWDY_CONTEXT`. If it fails, one of two things happens:

- **Tell an agent** (**Default** when there is one): the exit code and the end of the output go to the chosen agent like a thread's report. The agent deals with it, and the flow goes on
- **Stop the run** as failed. This is the one hard gate, since no agent can talk its way past it

**How a step and a run end** (48). An agent with a chat of its own, or one that continues, ends its step with one of three words:

| The agent | Then |
| --- | --- |
| `clowdy automation done "<result>"` | The next step starts. After the last one the run is done |
| `clowdy automation stop "<reason>"` | The whole run ends here, as done, or as failed with `--failed`. For example, it was not a bug |
| Asks a person with its question card | The run waits, and after the answer the same agent goes on |

- An agent at rest that said none of these gets a message that its step is open and should be closed or continued, at most three times in a row. Then the run waits for a person with the reason "stopped without a result". Work of its threads, workflows and CI it waits for is not a stop.
- This is today's rule for open tasks (`runs/autopilot.ts`: `decideContinue`, `MAX_CONTINUES`), with the step in place of a task. So an automation of one step has the same guarantee: it does not stop halfway in silence.
- A thread needs no such word. It ends by its report, and the agent that got the report says `done` when it has dealt with it. A review as a thread is therefore a part of its parent's work.
- An agent with a root chat of its own reports to nobody. Its result goes to the next step, so a step that continues the orchestrator has to follow if it should react.
- After a failed Script was told to an agent, that agent says `done` as well.
- An agent that crashed is retried twice in the same chat. A thread that still fails is reported to its parent, and when no later step is told of it the run ends as failed and Retry runs the thread again. The threads it opened are stopped. A root agent that still fails stops the run. **Default**
- The run ends when the PR is open. What comes later, such as CI or a tag, goes on in the same chat (see After the pull request).

**A run and a task** (49). The run is itself the record that holds the state, the log and the talk: in progress, waits for you, done, failed. It is not one more task on the board, since an hourly schedule would fill the board. When there is real work, there is a real task: the one that fired the run, or one the agent creates and links with today's commands. Then Clowdy keeps its status in step with the run.

A run has no comments, references or attachments of its own. Its page gathers what its chats have already: messages, Outputs, images and PRs. They live on the device, so Cloud keeps the result of each step, the links to PRs and the questions, and these can be read while the device is offline.

**Folder.** A step works where the step before it worked. An agent can get a copy of its own, and the later steps of its lane stay there. After the lanes the flow is back in the run's folder, and bringing the copies together is the work of the agent that comes next, as with threads today.

**Limits.** 30 steps, 2 to 5 lanes per parallel block, 30 minutes for a Script (`limits.script_minutes` or per-step `timeout_minutes`) and 6 hours of work for the whole run (`limits.run_minutes`), editable. Waiting for a person does not count. The time of the run is the only guard against agents that go in circles while they work. **Default**

**What is not guaranteed.** The order of steps and the exit codes of Scripts are facts kept by Clowdy. That an agent took a finding seriously, or stopped after three rounds, is its own judgment. The user prefers this to more rules.

## Work settings

The automation has the settings a chat has today: ask about important decisions, run tests, review, and what to do with the result (commit, push, pull request, merge, nothing). They are shown open in its form (18) and given to every agent of the run. Permissions are full by default (16). Questions never answer themselves on a timer.

**Result.** The agent commits, pushes, opens the pull request or comments by itself, as in a chat. The chosen result is added to its instructions, and the last step usually says it in words. `clowdy automation reply "<text>"` answers where the run came from: the Slack thread, the PR or the task. In the chats of the Automations account these commands use the Git and GitHub sign-in of the device, as the chats of members on a shared device do now. The Organization's own connection can replace it later. When an automation is saved, Clowdy says if the chosen result is not possible there. Merge happens only when an admin chose it for that automation (28). That is an instruction and not a barrier: only branch protection blocks a merge, and the form says so when a repository has none.

**After the pull request** (31). The chat that opened it goes on with it. Clowdy already wakes a chat when its CI ends. A tag from someone who can start the automation is delivered to that chat as a message, and does not start the flow again.

**Checks** (25). The instructions of automation chats ask the agent to check the work the way people use it, and to list in the PR or the task what it checked, how, and what it did not.

## Cost

Each step and run shows tokens, and cost when the agent reports it (27). Threads and sub-agents count. Cost is what the work would cost at API prices, not what a subscription charges, and the run says so. The figure is marked incomplete when any turn came without a cost, either because the agent does not report it or because the daemon restarted in the middle of a session. It uses the numbers of the Usage page, so the two agree.

## Needs a person

1. An agent asks with the question card it has today, and its turn ends. An approval is the same thing: the instruction says "show the plan and wait for a yes". Nothing stays running, so the answer can come days later and survives restarts. A thread cannot ask, so it reports to its parent, which asks.
2. The run shows **Waiting for answer**. A task moves to a **Waiting** column before Review.
3. Anyone with access to the Space answers in the task or in the chat. The first answer wins.
4. The answer becomes a message in that chat. The agent continues with its memory and worktree, and the task returns to In progress.

**Who is called** (26, 32). A question or a failed run calls the people assigned to the task. If there are none, it calls whoever started the run. If nobody did, as with a schedule or a person in Slack who has no account here, it calls no one.

- Those who are called get a notification, on the phone too, and a row in "Waiting for you" across all Spaces.
- Everyone with access sees the number on the Automations button and can answer. They get no push.
- A row says what the run waits for and since when, and opens the run. A failed run leaves the list when it is retried, dismissed, or a later run for its subject succeeds. Repeated failures of one schedule are one row. **Default**
- The data comes from Cloud, so the list works while devices are offline. An answer given then is stored in Cloud, and the run shows **Waiting for device** with no time limit.

Today's "Waiting for you" list exists only in the computer's title bar and reads from connected devices. Runs need their own source, and the phone needs the list itself.

Answers go through one inbound path, so an integration can deliver them later without changing the core (8). The first version accepts them only in Clowdy.

Clowdy moves the task to In progress at the start, to Waiting for a question or a failed run, and back. It moves the task to Review when the run ends, unless someone already moved it. A cancelled run returns the task to the status it had before. Done is set by people, or by an agent told to do so. **Default**

## Runs

States: `queued`, `preparing`, `running`, `waiting_user` (waiting for a person), `waiting_device` (waiting for device), `retrying`, `stopping`, `succeeded`, `failed`, `cancelled`. Step states: `pending`, `running`, `waiting_user`, `retrying`, `succeeded`, `failed`, `cancelled`, `skipped`.

- **Retry step** continues the same run from the failed step with its snapshot, worktree, chats and earlier results.
- **Run again** makes a new run with the original trigger data and the current automation.
- After a restart of Cloud or the device, a run continues or fails with a reason. It never disappears and never runs twice unnoticed. A device asks Cloud before it starts work that waited for a connection, so a start that Cloud has given up on never runs late.
- Runs are kept for 90 days and logs on the device for 30. **Default**

## Access

- Admins of the Organization create, edit, turn on and delete automations and connect services (5). A change made by an agent leaves the automation not verified, and it does not work until an admin confirms it ([format](format.md#not-verified)). Connecting a GitHub installation requires proof that the admin controls it.
- Everyone with access to the Space sees runs and chats, starts, cancels, retries, answers and writes in the chats.
- Access to automation chats is separate from access to the device. It includes reading the changes and screenshots of the run, and gives no terminal, other files or other chats. Still, whoever writes in such a chat directs an agent with full rights on that device, and the device's settings say so.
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
- **Replies**: how to post what an agent sends with `automation reply`, and later how to receive an answer

Connection secrets are encrypted in Cloud and never leave it. A device receives only short-lived access to one repository for its own Git operation, and it never reaches a log or an agent.

## Ready automations

Three ready automations are offered on the empty screen and when adding a new one (22). Choosing one opens the ordinary form already filled in. The admin picks the device and folder and turns it on. It is a copy, so later changes to ours do not touch it.

| Ready automation | Starts | Flow | Chat |
| --- | --- | --- | --- |
| Fix a bug | A task in To do with a chosen label | Orchestrator fixes. Test command, reported to it. Code and security review at the same time, as its threads. Orchestrator continues: closes the findings, opens a PR | Same, per task |
| Review a PR | A PR or MR from the team opens, or the agent is tagged | One agent that reviews and comments, and on a tag does what it asks | Same, per PR |
| Scheduled upkeep | Weekly | One agent that updates dependencies, repairs what broke, runs the tests and opens a PR | Same |

- What the user asked for earlier lives in their instructions as ordinary text to edit: fix serious mistakes and obvious bugs at once and return what is disputable, three rounds of review at most, then a draft PR and a question to a person.
- Fix a bug opens with the column for work to do, its roles and the flow filled in. The label, the device, the folder and the test command are left to the person. They stand in a note over the graph, each with the way to its field, and it is not saved without them. A Space with one folder has it chosen already. A project without tests needs the Tests step removed.
- Its reviewers take the roles of the Organization: Review for the code, and for security a role with that word in its name, otherwise Review. Where Review was removed they work in the Default role.
- On a schedule the agent continues its one chat and decides for itself (33). It is told what happened to its earlier PR, so it can add to it, start afresh or stop because the last one still waits for people.
- Each appears once its trigger exists, so Review a PR is not offered yet. None of them merges. **Default**

## Interface

- **Entry**: a labeled button at the left of the bar under the chat list, with the number of runs waiting for a person (20). On a phone it is in the same bar.
- **Runs**: the main screen. Active runs first, then history, with filters by automation and state.
- **Configure**: the list of automations and the graph of each. Choosing a ready automation shows its graph first.
- **Graph** (40): from top to bottom, with zoom and dragging of the view. Triggers first, then a card for each step, with lanes side by side. A card says whose thread it is. A press opens its settings at the side, on a phone in a drawer.
- The picture is arranged by itself. Steps are added with a plus on a line, and moved or removed in the card's menu. Cards and lines are not dragged by hand, so a change by an agent never spoils the layout. **Default**
- **Run**: the same graph with the state of each step, and the chosen chat or log at the side.
- **Editing by chat** (42): beside the graph, with changes marked and listed before a person confirms them. See [format](format.md).
- Automation chats are ordinary chats and never appear in the main chat list (4).

## Not in the first version

Several Cloud processes for one database: the first version supports one, as device connections do today. Webhook and "another automation finished" triggers, answers from outside services, isolation of runs, blocks for waiting, conditions, loops, approvals and review, placing cards by hand, a check that decides whether a schedule should start at all, user-made templates, merge rules by risk, learning from corrections, a statistics dashboard, spending limits, and distribution of secrets to devices.
