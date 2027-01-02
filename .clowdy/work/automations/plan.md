# Automations: plan

Feature task `CLO-1347`, part of `CLO-279`. [Specification](spec.md), [decisions](decisions.md), [research](research/index.md), [document and commands](format.md), mockups of the [graph](mockup-graph.html) and the [lists](mockup.html).

Status: approved by the user on 2027-01-01, then put on hold by them until the structure of a run is settled (decisions 36 to 47, open points at the end of `decisions.md`). No code is written before they say so. The outcome and checks of each stage are on its task. This file holds order, ownership and steps.

## Split into parts

**Proposed on 2027-01-02, waits for the user.** They find the whole too large and asked for independent parts, with the timer as the only trigger at first. Once confirmed, the stages below are regrouped and the tasks follow. Until then the tables below show the earlier order.

**Devices of the Organization are in the first version** (51). An admin picks one of them, and runs act there as the Automations account. We had proposed to start with the person's own device only, and the user refused.

**What becomes smaller instead.** Git works with what the device has. A member's chat on a shared device already pushes and opens PRs with the Git, `gh` or GitHub App of that device (`daemon.ts:312-317`, `536-540`), and repositories are cloned the same way (`git/cloneEngine.ts:501-548`). So the Organization's own GitHub connection (`CLO-1350`) is not needed for the first version. The PR then comes from the GitHub account of the device, and the setup says which one.

**The run lives on the device.** The device keeps the state of a run and goes on without Cloud, as agent-written workflows do. Cloud keeps the automations and the timer, sends "start this run", and gets a short copy for the list. A start that is sent twice runs once already today (`backend/worker/worker.ts:264-292`). This replaces the state machine in Cloud of stage 3.

The first version. Each part can be tried by itself:

| Part | What can be tried | Needs | Tasks |
| --- | --- | --- | --- |
| 1. Engine | `clowdy automation run --file flow.yaml`: agents and scripts, in order and at the same time, threads, done and stop, the reminder, stop and restart. No Cloud and no screens | | `CLO-1352`, `CLO-1354` |
| 2. Devices of the Organization | Pick a device and see whether it is ready. Start one chat there as the Automations account, which everyone in the Space can open | | `CLO-1348` |
| 3. Storage and timer | A saved automation starts by itself every N minutes on the chosen device. Versions, on and off, not verified | 1, 2 | `CLO-1351`, `CLO-282` |
| 4. Screens | List, graph with settings, run page | 3 | `CLO-1353` |
| 5. Editing by an agent | "Make an automation that…" in a chat, with the skill | 3 | `CLO-1368` |

Each part brings its own commands, so nothing waits for a later "commands" part:

| Part | Commands of `clowdy automation` |
| --- | --- |
| 1 | `check`, `run --file`, `runs`, `run-get`, `log`, `cancel`, `retry`, and inside a run `done` and `stop` |
| 2 | `devices`: the devices of the Organization and whether each is ready |
| 3 | `list`, `get`, `new`, `save`, `history`, `on`, `off`, `delete`, `run <name>`, `again` |
| 5 | None. The skill, the confirmation in the chat and "Change by chat" beside the graph |
| Integrations | `reply` |

Parts 1 and 2 go at the same time, and so do 4 and 5. The format of the document is fixed in part 1. Part 2 gets a security review.

After that, in any order, each without the others:

| Part | Tasks |
| --- | --- |
| Waiting for a person everywhere: one list, the phone, push. Before it a question shows where chats that wait show today | `CLO-1356` |
| Git and PRs through the Organization's own GitHub connection instead of the device's | `CLO-1350` |
| Roles of the Organization, several assignees | `CLO-1141`, `CLO-1349` |
| Start from a task | `CLO-285` |
| Integrations: the common part, then GitHub, GitLab and Slack one by one | `CLO-1355`, `CLO-1357`, `CLO-1358`, `CLO-1359` |

The final check `CLO-1360` then covers the first version, and each later part has its own.

## Rules for every stage

- Work stays on `kachurun/automations-software-factories` and its sub-branches until the user asks to bring it to `next`.
- The coordinating chat owns database schema versions and shared protocol files. A stage proposes its change, and the coordinator gives it a version, so parallel stages do not collide.
- Every table works in SQLite and Postgres. Compatibility with older app versions is not needed.
- The request channel to a device carries only start, cancel and query. Progress travels in a separate durable stream.
- Stages 1, 13 and 17 get an independent security review. Other reviews follow milestones.

## Milestone A: automations by hand and on schedule

| Stage | Task | Needs | Owns |
| --- | --- | --- | --- |
| 1. Account and chat access | `CLO-1348` | | `backend/store/serviceUsers.ts`, `backend/resourceAccess.ts`, `backend/machines/`, `actor.ts`, chat routes |
| 2. Git and PR from automation chats | `CLO-1350` | 1 | `backend/github*.ts`, `backend/http/routes/githubExecution.ts`, `git/`, `runs/git-tools.ts` |
| 3. Run state in Cloud | `CLO-1351` | 1 | a new `backend/automations/` |
| 4. Steps on the device | `CLO-1352` | 2, 3 | a new `apps/daemon/src/automations/`, `runs/prompts.ts` |
| 5. Cancel, overlap, recovery | `CLO-1354` | 4 | both automation folders |
| 6. Automations section | `CLO-1353` | 3 | a new `packages/app/src/features/automations/`, `ProjectSidebar.tsx`, navigation |
| 7. Schedule | `CLO-282` | 5, 6 | the schedule module and its form section |
| 8. Waiting for a person | `CLO-1356` | 5, 6 | the question store, question card in the chat, `shell/activity*`, notifications |
| 17. Commands and editing by chat | `CLO-1368` | 5, 6 | a new `runs/automation-tools.ts`, `cli/`, verification in `backend/automations/`, `packages/system-skills/skills/automations/` |

1. - [ ] Internal service identity that can prepare a Space and start one chat
   - [ ] Separate grant for automation chats and the threads under them, with no terminal, files or other chats
   - [ ] Note on the device's settings that Space members direct agents there
2. - [ ] Commit name of the account
   - [ ] An agent's ordinary push, PR, comment and merge work in such a chat through the Organization's connection, with no person signed in
   - [ ] Check of the chosen result when saving
3. - [ ] The automation document: four blocks with step ids, one validator that returns all problems at once, versions
   - [ ] Runs with their snapshot, steps and states
   - [ ] Manual start, run again, retry step, parallel limit, retention, admin rights
4. - [ ] Worktree per run, Script, Agent with an own chat, a thread or a continued chat, in order and at the same time
   - [ ] Agents start through the layer of `workflows/workers.ts`, and threads report through the existing notices
   - [ ] A step is over when the responsible agent says so. A failed Script tells its agent or stops the run
   - [ ] `automation done`, `stop` and `reply`, a reminder to a silent agent on the base of `runs/autopilot.ts`, instructions of automation chats, time limits, durable progress stream, tokens and cost
5. - [ ] Attempt numbers and deadlines, confirmation by Cloud before a late start
   - [ ] Stop that is delivered after access is removed
   - [ ] Same and new chat per subject, recovery after restarts
6. - [ ] Screens from the app's own components by `DESIGN.md`. `mockup-graph.html` is accepted as a concept, not for its sizes
   - [ ] One graph view shared with CI (`features/ciRuns/WorkflowGraph.tsx`, `graphLayout.ts`)
   - [ ] Graph with settings at the side for an automation, the same graph with states and cost for a run
   - [ ] Entry button, runs list, phone layout
   - [ ] Automation chats out of the main list and search
   - [ ] Ready automations: the choice and the filled-in form
7. - [ ] Times with a time zone, one run after missed times, offline retry
   - [ ] Ready automation: scheduled upkeep
8. - [ ] Questions in Cloud, one inbound path, first answer wins, agent resumes
   - [ ] Answers kept in Cloud while the device is offline
   - [ ] Runs in "Waiting for you" from Cloud, a new list on the phone, who is called
17. - [ ] Commands for everything the interface does, with the effective user checked and no fallback to the device's owner
    - [ ] Not verified after an agent's change, the list of changes, Confirm and Put back in the chat and on the graph, history
    - [ ] The skill, with examples that run through the real validator
    - [ ] Change by chat beside the graph

## Milestone B: software factory

| Stage | Task | Needs | Owns |
| --- | --- | --- | --- |
| 9. Roles of the Organization | `CLO-1141` | | `backend/settings.ts`, delegation settings, `DelegationPage.tsx`, Organization settings |
| 10. Several assignees | `CLO-1349` | 9 | task assignees in the backend, board and commands |
| 11. Task trigger | `CLO-285` | 8, 10 | the task module, Waiting column, question in the task, its form section |

9. - [ ] Split roles from usage limits, then move roles out of the personal scope
   - [ ] Devices read the Organization's roles. Move current Thread roles without loss
   - [ ] Copy roles, allow a role as an assignee
10. - [ ] One list of people and roles everywhere a task shows or changes its assignee
11. - [ ] Starts when a task begins to fit, loop protection, AI assignees as the team
    - [ ] Waiting column and answers in the task
    - [ ] Ready automation: fix a bug

## Milestone C: integrations

| Stage | Task | Needs | Owns |
| --- | --- | --- | --- |
| 12. Integration modules | `CLO-1355` | 3, 6 | the contract package, connections, event intake, its form section |
| 13. GitHub | `CLO-1357` | 2, 5, 12 | the GitHub package |
| 14. GitLab | `CLO-1358` | 13 | the GitLab package |
| 15. Slack | `CLO-1359` | 13 | the Slack package |

12. - [ ] Contract, encrypted connections, signed and unique events, limits
    - [ ] Form drawn from the module, Who can start, a test module that needs no core change
13. - [ ] Connection with proof of control, PR conditions, one automatic run, tags
    - [ ] The PR's own commit, trust carried by a run, replies as the Clowdy App
    - [ ] A tag in a PR that a run opened reaches its chat as a message. CI wakes the chat as it does today
    - [ ] Ready automation: review a PR
14. - [ ] GitLab.com and own servers by the same rules, with the ready PR review
15. - [ ] Mention and channel message, a thread as the subject, results in the thread

## Final check (stage 16, `CLO-1360`)

Needs 7, 11, 14, 15 and 17. The flows, each ready automation started from its filled-in form, load, security review of the whole, documentation and the full test suite once.

## Order

1. Stages 1 and 9 together
2. Stages 2, 3 and 10
3. Stages 4 and 6
4. Stages 5 and 12
5. Stages 7, 8, 13 and 17
6. Stages 11, 14 and 15
7. Stage 16

Milestone A is usable by itself, and the user can try it before B and C are finished.

## Needed from the user

- Before the code: the open points at the end of `decisions.md`
- Before stage 13: new permissions and event delivery for the Clowdy GitHub App, and a test repository
- Before stage 14: a GitLab test project
- Before stage 15: a Slack app and a test workspace

## Risks

- Stage 1 changes who can read chats. A mistake exposes private work, so nothing builds on it before its security review.
- Whoever writes in an automation chat directs an agent with full rights on that device.
- "Anyone" gives strangers the same. The warning informs and does not protect.
- Agents decide how many rounds they need, so a run can go in circles. Its time limit is the only guard, and the run shows its tokens and cost.
- Checks are the agent's own words. The project's test command and CI are the facts beside them.
- An agent can ignore a finding or a failed test that was told to it. Only a Script that stops the run, CI and branch protection cannot be talked past.
- Lanes that change the same code can conflict when brought together.
- Terms of AI providers for unattended use of subscriptions were not checked.
