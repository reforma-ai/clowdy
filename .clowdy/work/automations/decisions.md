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
| 20 | The entry point is a labeled Automations button at the left of the bar under the chat list. Archive moves to the right, beside hidden folders. When Space dots occupy the bar, only the icon stays. The section opens in place of the chat and the side panel | `images/footer.png`, variant 1. `images/entry.png` shows a rejected position |
| 21 | "Anyone" stays in "Who can start" with a warning, chosen after learning that an agent cannot be reliably restricted | Confirms decision 17. Runs started by outsiders have full permissions |
| 22 | Three ready automations ship with the first version: fix a bug, review a PR, scheduled upkeep | 22 to 27 were accepted together after the [study of Obvious](research/obvious.md). Details in `spec.md` marked Default are proposals |
| 23 | A failed step can return work to an earlier Agent step with the reason, up to 3 times | Replaces the draft's "no loops". Other loops stay out |
| 24 | A step can require approval before the next one | Same waiting mechanism as decision 8 |
| 25 | Each run and PR shows proof: what was checked and how, screenshots, what was not checked | |
| 26 | One list of everything that waits for a person across Spaces, with answers from the phone | The computer has such a list for chats (`packages/app/src/shell/ActivityStatus.tsx`), filled from connected devices. The phone shows only a dot (`shell/mobile/MobileShell.tsx`). Runs need a source in Cloud and the phone needs a list |
| 27 | Tokens and cost are shown for each run | Agents report cost at API prices, and not all of them do (`packages/protocol/src/usage.ts`) |
| 28 | Nothing merges by default | Proposed with 22 to 27 and not objected to |
| 29 | Replaced by 34. It said that the agent calls its own reviewer and no separate review is needed | The user rejected it: the agent that did the work is biased, and nobody knows how it will call the reviewer |
| 30 | After the third return a person is called, and the work so far is opened as a draft PR with the open problems | |
| 31 | After a PR is open, the same agent in the same chat repairs failed CI and does what a team member asks with a tag, up to 3 times in a row | The daemon already wakes a chat when CI ends (`apps/daemon/src/runs/ciRuns.ts`). Needs the events of stages 13 and 14 |
| 32 | A waiting run calls the people assigned to the task, otherwise whoever started it, otherwise no one. Everyone with access sees the number on the Automations button, without a push | |
| 33 | Scheduled work goes into one chat, and the agent decides what to do when its earlier result is not handled yet | No fixed rule to skip or to open another PR |
| 34 | A Review step set up in the automation starts several independent reviewers at once after the agent, for example code review and security review, and returns their findings to it | Asked for by the user. Accepted with its stop rules in `spec.md`: Clowdy counts after each round, a dispute goes to a person at once, and 3 repeats end in a draft PR |
| 35 | A Review step can let its reviewers fix things themselves. What they fix and what they return is written in plain words in their instruction | The user wants serious mistakes and obvious bugs fixed at once and disputable points returned. Reviewers read at the same time and fix in turn |
| 36 | A run has one root chat, the orchestrator. It knows all steps of the automation and decides whether to work itself or through its own threads. All other agents of the run are threads under it | Replaces a root chat per step. Changes 15: a "new chat" for a later Agent step is a thread under the orchestrator |
| 37 | Clowdy moves the steps and decides when a review circle is over. The orchestrator sees everything | |
| 38 | Every run starts with the orchestrator. All other agents are threads under it, also when the automation starts them, and it wakes when they have finished | Settles the open point on waking and changes 23: work returns to the orchestrator, not to a chosen step. That it closes each agent's step is our reading of this |
| 39 | Steps can branch by a condition and run in parallel | The user called both useful and asked to think them through. Replaces the draft's strictly linear order |
| 40 | The automation is drawn as a graph, not as a flat list | Zoom, dragging and layout exist for CI (`packages/app/src/features/ciRuns/WorkflowGraph.tsx`, `graphLayout.ts`) |
| 41 | No separate requirements on an approval | It is ordinary text of a rule, and the user can write anything there |
| 42 | Everything the interface changes or starts is also a `clowdy` command, and a system skill teaches agents to create and edit automations | To be designed now, see `format.md` |
| 43 | Parallel lanes may hold whole chains of steps | We proposed single steps only. The user expects the flow to run the way it is set up |
| 44 | Automations live in Cloud as JSON and belong to a Space, not as files in a repository. YAML is only what an agent reads and writes | |
| 45 | Clowdy gives only blocks: start an agent, run a script, in order, at the same time. The rest is the agents' own judgment and what chats can already do | The user's rule against an overcomplicated system. Replaces the built-in rules of 7, 23, 24, 30, 34, 35, 37, 38 and the conditions of 39. What they asked for lives on as text in the instructions of the ready automations |
| 46 | Each agent of a flow is a root chat or a thread of an agent before it. A thread reports to its parent when it stops, as now | Replaces 36. Continuing an earlier agent's chat stays from 15 |
| 47 | A change by an agent makes the automation not verified. It does not work until a person confirms it by hand | Replaces our proposal of a separate draft |
| 48 | An agent that stopped with its step open is told to close it, as Autopilot does with open tasks. A thread is done when it ends | The user would take the end of a chat as done, or a reminder. The reminder is chosen because it also covers an agent that stopped halfway. After three in a row a person is called, as Autopilot leaves it to the user |
| 49 | A run belongs to its automation and is neither a task on the board nor a hidden kind of task | The user finds it cleaner and worried about building comments, references and attachments twice. Not needed: the chats of a run have messages, Outputs, images and PRs already (`chat_outputs`, `chat_pull_requests`). A hidden kind would have to be left out in every query of tasks, in 18 backend files |
| 50 | The graph is accepted as a concept only | The user finds the sizes of the mockup wrong. The real screens are built from the app's components by `DESIGN.md` and measured, not copied from it |
| 51 | The device is chosen from the devices of the Organization, in the first version too. It must be clear whether it is set up and what is missing | The user calls this the base that cannot be cut |
| 52 | The split into parts is accepted and the code starts. Open choices are settled by us and written down here | The user said to do all of it while they are away. The first version comes first, then the later parts that need nothing from the user |
| 53 | Settled by us while the user was away. A script that a restart interrupted counts as failed and never runs again by itself | It may have published something already. Only retry runs it again |
| 54 | `done` is refused while threads the agent started itself still work. `retry` is refused when it would share a chat with a newer run of the subject, and it brings an archived chat back | The refusal names what works, so the agent can wait or stop it |
| 55 | A run that cannot be stopped says what it waits for. A second cancel after a minute closes it, and the next run takes a new chat and worktree | Never by a timer, since something may still be running |
| 56 | Members of the Space see changes only of chats in a worktree of their own. New worktree is the default | In a shared folder the changes would show other people's files |
| 57 | On the path of a device only the owner of the device counts as the user, also for changing automations | The name of the chat's owner comes from the device and can be made up. An admin edits by chat on a device of their own, or in the interface anywhere |
| 58 | Messages in automation chats carry the real person as their author | Seen by people and told to the agent |
| 59 | A caller with a limited permission mode, sandbox or role cannot start or retry a run | A script runs with the rights of the daemon's user |
| 60 | Runs that wait for a person count among the 3 at once. An automation that is off can be started by hand. Deleting one lets its running runs finish | Otherwise a schedule would pile up questions nobody answers |
| 61 | A run in line takes the newest verified version when it starts | A correction would else not reach the runs behind it |
| 62 | At most 1000 finished runs are kept for each automation, beside the 90 days | Every minute would leave about 130,000 |
| 63 | A command in the background explains the silence of an agent only for as long as a script may take, then it is reminded | A dev server left running held a run for hours |
| 64 | An answer while the device is offline comes with the later part about waiting (`CLO-1356`) | The question is readable, and answering needs the device |
| 65 | A member without a device gets a way into Automations on the screen that asks to connect one | Everyone with access to the Space sees its runs (`spec.md`), and had no door |
| 66 | A run with a failed step that no later agent step was told of is failed, and Retry runs that step again. A failure the flow went on with is not repeated | Before, only the last step in document order decided, and a failed reviewer could end as a success |
| 67 | A run with the result `commit` or `nothing` never pushes by itself. Sync on the timer leaves its worktree alone while the run goes on, and not after it | The format has `commit` and `push` as different results. A block for ever would also stop an ordinary chat in that worktree |
| 68 | The time with the computer off or asleep is not work. The clock is saved every 15 seconds and with every step | A run left over night would fail on its time limit |
| 69 | What a device denies a role stays denied there in every Space, also when the Organization's role allows it. A device moves its roles for one owner only | Nobody loses a restriction by an update, and the next owner of a computer does not get the texts of the last one |
| 70 | A task changed by an agent with limited permissions starts nothing by itself. A failed run with that reason is kept, and a person can start it | Otherwise such an agent gets full-rights work through a task (59), and a silent refusal would hide it |
| 71 | Switching an automation off cancels the triggered runs that no device has taken. Runs at work and runs a person started go on | With a long line the switch was no brake |
| 72 | A run started by a trigger does not depend on the access of whoever changed the task | An administrator confirmed the automation |
| 73 | A fault in an automation never makes the change of a task fail | The board must work whatever automations do |
| 74 | Who can start belongs to each trigger and not to the automation | One automation can listen to a closed channel and to a public repository |
| 75 | A start whose person the service does not know or does not confirm is kept as a failed run with the reason. A known person who may not start it leaves no run | The first needs somebody to look. The second would let strangers fill the list |
| 76 | Chosen people and anyone start also without a word about the team, and their run then counts as one of an outsider | The choice was the administrator's. The trust is still not that of the team |
| 77 | An event that opens something waits up to a minute while runs are at work, for the link that a run reports. Other events wait ten seconds, and only for runs of outsiders. A link counts for what is opened until a minute after the end of its run | A pull request that an outsider's run opened would otherwise pass as one of the team |
| 78 | Secrets of connections are encrypted with the key Cloud already has for its other secrets. Moving Cloud means moving the key too | A second key would be one more thing to lose |
| 79 | What a run made keeps the trust of that run, whoever writes about it later. So does a chat that held a run of an outsider | The code and the words of the outsider are in it still |
| 80 | Events about what a run made go on with the chain of the newest run about it. Run again by a person begins a new chain, and so does an hour without a run about it. Refused starts do not count | The service cannot tell a person from an agent that uses their account, so a loop would have no end. People who comment on a pull request all day are not stopped, and after five starts close to each other a person is needed |
| 81 | A run that waits for a person holds back no events | An outsider could stop the team with a question nobody answers |
| 82 | A run that was cancelled or that Cloud gave up does not reply. One that came to its own end does | Its chat goes on when a person writes there |
| 83 | The GitHub module is written before there is access to a real GitHub, against a fake one and the documented events (the user, 2027-01-02) | The live try waits for the permissions and events of the App and a test repository |
| 84 | One GitHub App serves the whole Cloud: the one that carries the commits and pull requests of automations already (the user, 2027-01-02) | Events come to one shared address that finds the connection by the installation. An administrator connects an installation in the app, with proof that it is theirs |
| 85 | The GitHub App gets two more permissions: read **Issues** and read **Members** of the organization (the user, 2027-01-02) | Comments of a pull request come as `issue_comment`, and the proof asks whether the person is an owner. Every account that has the App has to accept them once |
| 86 | A tag by the team may push to the branch of a pull request that a person opened, in the same repository and never by force (the user, 2027-01-02) | "Fix this" in a comment then ends in the pull request itself. Nothing is pushed to a fork |

Nothing is open.

Running the flow through agent-written workflow scripts is not proposed: the engine has no wait for a person, no return to an existing chat and no shell, and a picture cannot be drawn from a script. The launch of agents is shared with it (`apps/daemon/src/workflows/workers.ts`).

Smaller defaults are in `spec.md`, marked as defaults the user can change.
