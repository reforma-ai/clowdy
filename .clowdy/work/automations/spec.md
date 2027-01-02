# Automations: specification

Feature task `CLO-1347`. Based on the user's draft, [settled decisions](decisions.md) (numbers in parentheses) and [research](research/index.md). Screens: [graph, run and editing by chat](mockup-graph.html), [lists and board](mockup.html), entry point: [footer](images/footer.png). The document, commands and skill for agents: [format](format.md). Items marked **Default** were chosen while writing and can be changed by the user.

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
- Loops: changes made by a run never start the same automation on the same subject, except follow-ups on its own PR (see Delivery), and a chain of runs stops at depth 5. **Default**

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

## Steps

Every run begins with the orchestrator (38). Then steps run from top to bottom, and the next one starts only after success. A step can also choose a branch, run several agents at once, return work or wait for approval (below).

**One chat per run** (36). A run has one root chat, the orchestrator. Every other agent of the run, reviewers included, is a thread under it, also when Clowdy starts it. With the same-chat setting the next run for the task or PR continues this chat.

- The orchestrator is the fixed first card of the graph. It gets the task, its own instruction and the list of all steps. An automation may consist of it alone.
- It decides whether to do its work itself or to hand it to its own threads, and may start anything it can start today, an agent-written workflow included.
- Clowdy moves the run from step to step and starts the configured agents and reviewers (37). The orchestrator cannot skip a step, call a Script or Review passed, or message or stop a reviewer that Clowdy started.
- Every start, end and result of a step appears in the orchestrator's chat as it happens, for people and for the agent.

**When the orchestrator wakes** (38). Clowdy wakes it with one message when the agents of a step have all ended, failed ones included. Parallel lanes count separately. In between it is not disturbed.

| A step ended | The orchestrator |
| --- | --- |
| An agent's | Looks at the work, then closes the step with its report or sends that agent back to finish |
| All parallel lanes | Brings their results together, then closes the step |
| A Script or a Review that returns work | Gets the reason or the findings, and fixes them itself or gives them to the agent that did the work, which still has its memory |
| A Script or a Review that passed | Is not woken. The result waits in its chat |

The next step starts only when its turn is over, so two never work in one folder. Parallel lanes have folders of their own.

**Script** runs in the run's folder with the rights of the daemon's user. Exit code 0 is success. It reads the context from a JSON file named in `CLOWDY_CONTEXT` and may write its result as JSON to the file named in `CLOWDY_OUTPUT`.

**Agent** gives an instruction and the context, either to the orchestrator (**Default**) or to a chosen role in a thread of its own (15). AI assignees of the task arrive as the team, not as one merged prompt.

An Agent step ends with an explicit report of the orchestrator (7): success, failure or needs a person, with a summary and optional data. Without one there is a single reminder, then the step fails.

**Choose** (39) sends the run down one of two to six branches. Each has a name and a condition in plain words, and the last one is "otherwise".

- Who decides is set per step: the orchestrator by the conditions in words (**Default**), a Script that prints the name of a branch, or a person through the same waiting as an approval. There is no separate rule builder: an exact rule is a Script.
- An unknown or missing answer takes "otherwise", and the run says so. The choice and its reason are kept.
- A branch is a list of steps of any kind, further choices included, up to three levels deep. An empty branch goes straight on.
- After a branch the run continues with the step below the choice. A branch can also end the run with **Finish** and its own result, for example a comment instead of a pull request.
- A return does not choose again. The run stays in its branch.

**Parallel** (39, 43) starts two to five lanes at once and waits for all of them. A lane is a list of steps of any kind, often a single one, and what is set up is what runs.

- Each lane works in its own copy of the run's folder from the same commit. When all have finished, the orchestrator brings their changes together and closes the step. Steps below then check the combined result. **Default**
- Events from lanes reach the orchestrator one at a time, each naming its lane and folder. While it deals with one, another lane that needs it waits, and the run shows that. Agents, Scripts and reviewers of other lanes keep working.
- A return, a round of review and an approval belong to their lane and do not stop the others. The run counts as waiting for a person only when no lane can go on.
- A lane that fails does not stop the others. When all have ended, the step fails with the list of what failed. Retry continues only the failed lanes.
- **Finish** is not allowed inside a lane, since it would end the work of the others. The validator says so. **Default**

An automation has at most 30 steps, counted with all branches. Lines never go back up, apart from a return, so every run ends.

**Review** (34) starts one to five reviewers at once. Each has a role and an instruction, for example code review and security review. Clowdy chooses and starts them, so the agent that did the work has no say in who checks it or what they are told.

- **Round.** Clowdy commits the work, and every reviewer reads that same commit at the same time. Reviewers get the task, the changes and the results of Scripts, but not the working agent's opinion of its work. Each works in a new thread under the orchestrator.
- **Findings.** A reviewer returns a list: where, why, and one of three marks. **Fix myself**, **return** to the agent, or **suggestion**. The reviewer's instruction says in plain words what belongs where, for example "fix serious mistakes and obvious bugs yourself, return what is disputable". There is no separate rule builder.
- **Fix myself** exists only when the step allows reviewers to fix (35). While reading, nobody edits. When all have finished, those with something to fix do it one after another in the same folder, each with its own commit. Two reviewers therefore never overwrite each other. Without that permission reviewers only read, and if the folder changed Clowdy puts the commit back and says so in the run.
- **Return.** All returned findings go to the orchestrator as one message. Each gets an answer: fixed, or disagrees and says why. Only the reviewer who raised a finding can close it.
- **Suggestion** never starts another round. Suggestions are listed in the PR.
- **Next round.** After any change to the code, by the agent or by a reviewer, the Scripts between the last Agent step and the Review run again, then the same reviewers continue their chats. They check their open findings and what changed since, including the fixes of the other reviewers. Anything new about code that did not change is a suggestion, so the circle closes.
- A single reviewer who fixed something is not checked by another one. Its fixes are then covered by the Scripts only, and the PR lists them as made by the reviewer.
- A reviewer that could not finish is retried, then the run waits for a person. It never counts as a pass.

**When the circle stops.** Reviewers judge the code, and Clowdy decides about the circle. After each round, when every reviewer has finished, it counts. The agent that did the work has no say.

| After a round | Then |
| --- | --- |
| No open finding, and the code did not change in this round | The next step |
| Reviewers fixed something themselves | Scripts and one more round over those fixes |
| Something was returned | The agent works, then Scripts and one more round |
| The agent disagreed, and the reviewer still insists | A person decides at once |
| The agent changed nothing, and a finding is still open | A person decides at once |
| The third repeat is over, and a finding is still open | Draft PR with the list, and a person decides |

The limit of 3 covers every repeat, whoever changed the code.

An automation with a Review step tells its agent not to call reviewers of its own, so nothing is checked twice.

**Context** has separate parts: `run`, `trigger`, `subject` and `steps.<id>.result`. A result is limited to 256 KB and stays on the device for later steps, and Cloud keeps a short copy. Larger output is passed as a path. Text from outside services is marked as data, not instructions. This lowers the risk of prompt injection and does not remove it.

**Retry.** Attempts and delay are set per step. Agent steps retry temporary failures twice in the same chat. Scripts do not retry unless asked, because they may repeat side effects. **Default**

**Return to an earlier step** (23). "If it fails" is set on a Script: stop the run (**Default**), or return the work. A Review always returns what it marked so.

- A Script returns work when it exits with an error. A Review returns work by its returned findings. Failure of an Agent step means it could not do its job, and it stops the run. A lost connection, a provider error or a time limit does not return work either.
- Work always returns to the orchestrator, so there is no target to choose and it is clear in every branch who gets it (38). It gets the findings, or the exit code and the end of the output. After its turn the Scripts and Reviews since the last Agent step that ran go again in order. The graph shows which ones, since a Script may repeat side effects.
- At most 3 returns per step in one run. The count does not reset when another step returns work. **Default**
- After the third, the work is not lost (30): when the result is a pull request or a merge, Clowdy opens a draft PR with the open problems listed, and the run waits for a person. Choices: accept as it is, which marks the PR ready, send back with a comment, or cancel, which leaves the draft. With another result the run waits with the same choices and no PR.
- Every pass is kept in the run. Context holds the latest results.

**Approval** (24). Any step can require approval before what follows, including the last one before delivery. It is off by default.

- The run waits the same way as for an answer and shows the step's summary, its checks and the changes. The approval is for that exact commit. Choices: approve, send back with a comment, cancel the run.
- Sending back gives the comment to the orchestrator and does not count as a return.
- There are no separate requirements to fill in (41). What a person should look at belongs in the step's instruction.
- A message in the step's chat while it waits is an ordinary message. The agent answers, and approval is asked again for what is there then.
- If a step runs again after a return, its approval is asked again.
- Anyone with access to the Space can approve, and the first decision wins. A replaced run's request no longer accepts one. **Default**

**Time limits.** 30 minutes for a Script and 6 hours of work for an Agent step, both editable. Waiting for a person does not count. **Default**

## Work settings

Shown open in the form, with no Safe or Full switch (18): ask about important decisions, run tests, and where the result goes (pull request, branch, merge, comments, or nothing). Agents get their own "automation" mode instructions. Permissions are full by default (16).

**Delivery.** After all steps and approvals, Clowdy itself delivers the result: it pushes the branch and opens the pull request from the last Agent step's report, or posts the comments, or merges. Agents are told not to do it. Delivery is retried on its own and never sends work back. No changes means there is nothing to deliver, and the run succeeds.

The default is a pull request. Merge happens only when an admin chose it for that automation (28). Clowdy then waits for CI first.

Commits carry the name of the Automations account. Push, pull requests, merges and comments go through the Organization's connected GitHub or GitLab. When an automation is saved, Clowdy checks that the chosen delivery is possible and says what is missing.

**After the pull request** (31). A PR opened by a run belongs to the run's subject, so its work continues in the same chat with the same agent.

- Failed CI, a merge conflict, or a tag from someone who can start the automation begins a follow-up run there. The text of the tag is the request. The run goes through the same steps, tests and review included, and reviewers look at what changed since.
- Such a tag goes only to the automation that opened the PR.
- At most 3 follow-ups in a row for CI and conflicts, then the run waits for a person. A tag starts the count again. **Default**
- CI is shown in Checks as a fact.
- The daemon already wakes a chat when its CI ends. In automation chats that signal goes to the run, so no work happens outside it.

**What this does not guarantee.** An agent has a full shell, and the device's user may be signed in to `gh` or Clowdy there. Not publishing, not merging and not approving by itself are Clowdy's own rules plus instructions, not a barrier. Cloud refuses approvals that come from an agent's session, which stops mistakes and not a hostile agent. Only branch protection blocks a merge. When a repository has none, the form says so.

## Proof of checks

Each Agent step reports what it checked (25): what, how, and whether it passed, failed or was not checked, with screenshots for visible changes.

- The run shows the list. A pull request gets a Checks section that Clowdy writes from the reports and keeps current.
- The instructions ask the agent to check a feature the way people use it, and to name what was not checked.
- Checks by an agent are marked as its own report. A Script's exit code is shown as a fact.
- When tests are on and a report lists no checks, the one reminder asks for them. If there are still none, the run says that nothing was checked. **Default**
- Screenshots stay on the device like the chat and open from the run while it is online, so pictures of a private product do not go to Cloud. Pull requests link to the run instead of embedding them. **Default**

## Cost

Each step and run shows tokens, and cost when the agent reports it (27). Threads and sub-agents count, and so do repeated passes. Cost is what the work would cost at API prices, not what a subscription charges, and the run says so. The figure is marked incomplete when any turn came without a cost, either because the agent does not report it or because the daemon restarted in the middle of a session. It uses the numbers of the Usage page, so the two agree.

## Needs a person

1. The agent reports that it needs a person, attaches questions with options, and its turn ends. Nothing stays running, so the answer can come days later and survives restarts.
2. The run shows **Waiting for answer**. A task moves to a **Waiting** column before Review.
3. Anyone with access to the Space answers in the task or in the chat. The first answer wins.
4. The answer becomes a message in that chat. The agent continues with its memory and worktree, and the task returns to In progress.

**Who is called** (26, 32). A question, an approval or a failed run calls the people assigned to the task. If there are none, it calls whoever started the run. If nobody did, as with a schedule, it calls no one.

- Those who are called get a notification, on the phone too, and a row in "Waiting for you" across all Spaces.
- Everyone with access sees the number on the Automations button and can answer. They get no push.
- A row says what the run waits for and since when, and opens the run. A failed run leaves the list when it is retried, dismissed, or a later run for its subject succeeds. Repeated failures of one schedule are one row. **Default**
- The data comes from Cloud, so the list works while devices are offline. An answer given then is stored in Cloud, and the run shows **Waiting for device** with no time limit.

Today's "Waiting for you" list exists only in the computer's title bar and reads from connected devices. Runs need their own source, and the phone needs the list itself.

Answers go through one inbound path, so an integration can deliver them later without changing the core (8). The first version accepts them only in Clowdy.

Clowdy moves the task to In progress at the start, to Waiting for a question, an approval or a failed run, and back. It moves the task to Review when it delivers, unless someone already moved it. A cancelled run returns the task to the status it had before. Done is set by people, or by an agent told to do so. **Default**

## Runs

States: queued, preparing, running, waiting for a person, waiting for device, retrying, delivering, succeeded, failed, cancelled.

- **Retry step** continues the same run from the failed step with its snapshot, worktree, chats and earlier results.
- **Run again** makes a new run with the original trigger data and the current automation.
- After a restart of Cloud or the device, a run continues or fails with a reason. It never disappears and never runs twice unnoticed. A device asks Cloud before it starts work that waited for a connection, so a start that Cloud has given up on never runs late.
- Runs are kept for 90 days and logs on the device for 30. **Default**

## Access

- Admins of the Organization create, edit, turn on and delete automations and connect services (5). Agents prepare such changes as drafts ([format](format.md#draft-and-apply)). Connecting a GitHub installation requires proof that the admin controls it.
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
- **Replies**: how to post a result, and later how to receive an answer

Connection secrets are encrypted in Cloud and never leave it. A device receives only short-lived access to one repository for its own Git operation, and it never reaches a log or an agent.

## Ready automations

Three ready automations are offered on the empty screen and when adding a new one (22). Choosing one opens the ordinary form already filled in. The admin picks the device and folder and turns it on. It is a copy, so later changes to ours do not touch it.

| Ready automation | Starts | Work | Chat | Result |
| --- | --- | --- | --- | --- |
| Fix a bug | A task in To do with a chosen label | Agent, the project's test command, then Review with a code and a security reviewer | Same, per task | Pull request |
| Review a PR | A PR or MR from the team opens, or the agent is tagged | One Agent step. On a tag it does what the tag asks | Same, per PR | Comments, and commits to that PR when the tag asks for a change |
| Scheduled upkeep | Weekly | One Agent step that updates dependencies and repairs what broke, then the test command | Same | Pull request |

- Its reviewers may fix, with the instruction "fix serious mistakes and obvious bugs yourself, return what is disputable".
- Tests come before the review, so reviewers do not spend time on broken work. Either reviewer can be removed.
- The test command is a Script step that returns work to the agent when it fails. The form asks for the command, and it can be left empty.
- On a schedule the agent continues its one chat and decides for itself (33). It is told what happened to its earlier PR, so it can add to it, start afresh or stop because the last one still waits for people.
- Each appears once its trigger exists. None of them merges, and approval is off. **Default**

## Interface

- **Entry**: a labeled button at the left of the bar under the chat list, with the number of runs waiting for a person (20). On a phone it is in the same bar.
- **Runs**: the main screen. Active runs first, then history, with filters by automation and state.
- **Configure**: the list of automations and the graph of each. Choosing a ready automation shows its graph first.
- **Graph** (40): from top to bottom, with zoom and dragging of the view. Triggers and the orchestrator come first, the result last. Reviewers, and parallel lanes of one step each, are rows inside one card. Longer lanes stand side by side and meet again below. A dashed line leads back to the orchestrator. A press on a card opens its settings at the side, on a phone in a drawer.
- The picture is arranged by itself. Steps are added with a plus on a line, and moved or removed in the card's menu. Cards and lines are not dragged by hand, so a change by an agent never spoils the layout. **Default**
- **Run**: the same graph with the state of each step, branches not taken faded, and the orchestrator's chat, a step's agent or the log at the side.
- **Editing by chat** (42): beside the graph, with changes marked and listed before they apply. See [format](format.md).
- Automation chats are ordinary chats and never appear in the main chat list (4).

## Not in the first version

Several Cloud processes for one database: the first version supports one, as device connections do today. Webhook and "another automation finished" triggers, answers from outside services, isolation of runs, loops other than a return, placing cards by hand, a check that decides whether a schedule should start at all, user-made templates, merge rules by risk, learning from corrections, a statistics dashboard, spending limits, and distribution of secrets to devices.
