# Automations: plan

Feature task `CLO-1347`, part of `CLO-279`. [Specification](spec.md), [decisions](decisions.md), [research](research/index.md), [document and commands](format.md), mockups of the [graph](mockup-graph.html) and the [lists](mockup.html).

Status: approved by the user on 2027-01-01, then put on hold by them until the structure of a run is settled (decisions 36 to 42, open points at the end of `decisions.md`). No code is written before they say so. The outcome and checks of each stage are on its task. This file holds order, ownership and steps.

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
| 2. Git identity and delivery | `CLO-1350` | 1 | `backend/github*.ts`, `backend/http/routes/githubExecution.ts`, `git/`, `runs/git-tools.ts` |
| 3. Run state in Cloud | `CLO-1351` | 1 | a new `backend/automations/` |
| 4. Steps on the device | `CLO-1352` | 2, 3 | a new `apps/daemon/src/automations/`, `runs/prompts.ts` |
| 5. Cancel, overlap, returns, recovery | `CLO-1354` | 4 | both automation folders |
| 6. Automations section | `CLO-1353` | 3 | a new `packages/app/src/features/automations/`, `ProjectSidebar.tsx`, navigation |
| 7. Schedule | `CLO-282` | 5, 6 | the schedule module and its form section |
| 8. Waiting for a person | `CLO-1356` | 5, 6 | the question store, question card in the chat, `shell/activity*`, notifications |
| 17. Commands and editing by chat | `CLO-1368` | 5, 6 | a new `runs/automation-tools.ts`, `cli/`, drafts in `backend/automations/`, `packages/system-skills/skills/automations/` |

1. - [ ] Internal service identity that can prepare a Space and start one chat
   - [ ] Separate grant for automation chats and the threads under them, with no terminal, files or other chats
   - [ ] Note on the device's settings that Space members direct agents there
2. - [ ] Commit name of the account
   - [ ] Push, PR, comment and merge through the Organization's connection with no person signed in
   - [ ] Check of the chosen delivery when saving
3. - [ ] Definitions, snapshots, runs, steps, attempts and the state machine
   - [ ] Manual start, run again, retry step, parallel limit, retention, admin rights
   - [ ] Returns with their limit, waiting for approval, checks and usage of each attempt
   - [ ] The automation document with step ids, branches and parallel work, one validator that returns all problems at once, versions
   - [ ] Delivery as its own last action, with its own retry
4. - [ ] Worktree per run, Script and Agent steps, context and results
   - [ ] One orchestrator chat per run that knows all steps, other agents as its threads, step events in its chat
   - [ ] The orchestrator wakes when the agents of a step have finished, and closes the step
   - [ ] Branches: choice by the orchestrator or a Script, Finish with its own result. Parallel lanes with any steps in their own copies, events to the orchestrator one at a time
   - [ ] Review step: reviewers at once on one commit, findings as data, on a worker layer shared with `workflows/workers.ts`
   - [ ] Explicit report with one reminder, modeled on `workflow_result`
   - [ ] Automation mode instructions, retry, time limits, durable progress stream
   - [ ] Checks in the report, screenshots on the device, Checks section in the PR
   - [ ] Delivery by Clowdy after the steps, tokens and cost with threads and sub-agents, incomplete cost marked
5. - [ ] Attempt numbers and deadlines, confirmation by Cloud before a late start
   - [ ] Stop that is delivered after access is removed
   - [ ] Same and new chat per subject, recovery after restarts
   - [ ] Return to the orchestrator with the reason, in a branch too, draft PR after the third
   - [ ] Rounds of review: answers to findings, fixes by reviewers in turn, the same reviewers again, early stop on a dispute or no change
6. - [ ] `mockup-graph.html` accepted by the user before the code
   - [ ] One graph view shared with CI (`features/ciRuns/WorkflowGraph.tsx`, `graphLayout.ts`): cards of different heights, branch names, the line back
   - [ ] Graph with settings at the side for an automation, the same graph with states for a run
   - [ ] Entry button, runs list, phone layout
   - [ ] Automation chats out of the main list and search
   - [ ] Review step in the form and its rounds and findings on the run
   - [ ] Settings for return and approval, passes, checks and cost on the run
   - [ ] Ready automations: the choice and the filled-in form
7. - [ ] Times with a time zone, one run after missed times, offline retry
   - [ ] Ready automation: scheduled upkeep
8. - [ ] Questions in Cloud, one inbound path, first answer wins, agent resumes
   - [ ] Approval of an exact commit with its changes shown: approve, send back, cancel
   - [ ] A choice of branch by a person
   - [ ] Answers kept in Cloud while the device is offline
   - [ ] Runs in "Waiting for you" from Cloud, a new list on the phone, who is called
17. - [ ] Commands for everything the interface does, with the effective user checked and no fallback to the device's owner
    - [ ] Drafts with a list of changes, Apply in the chat and on the graph, history and restoring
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
    - [ ] Follow-up runs in the same chat after failed CI, a conflict or a tag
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
- Before the code of stage 6: a look at `mockup-graph.html`
- Before stage 13: new permissions and event delivery for the Clowdy GitHub App, and a test repository
- Before stage 14: a GitLab test project
- Before stage 15: a Slack app and a test workspace

## Risks

- Stage 1 changes who can read chats. A mistake exposes private work, so nothing builds on it before its security review.
- Whoever writes in an automation chat directs an agent with full rights on that device.
- "Anyone" gives strangers the same. The warning informs and does not protect.
- Returns and follow-ups multiply usage: one run can repeat its steps up to 3 times for each step that returns work, and each round of review costs one agent per reviewer. The run shows it, and no spending limit stops it.
- Checks are the agent's own words. The project's test command and CI are the facts beside them.
- Branches and parallel work make stages 3 to 6 larger. Branches and lanes are both lists inside a step. Parallel lanes with their own returns, reviews and approvals are the hardest part of stages 4 and 5, and lanes that change the same code can conflict when brought together.
- Stage 13 grew with follow-up runs. If it becomes too large, they move to a stage of their own.
- Terms of AI providers for unattended use of subscriptions were not checked.
