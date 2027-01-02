# Automations: plan

Feature task `CLO-1347`, part of `CLO-279`. [Specification](spec.md), [decisions](decisions.md), [research](research/index.md), [document and commands](format.md), mockups of the [graph](mockup-graph.html) (a concept, not for sizes) and the [lists](mockup.html).

Status on 2027-01-02: the first version and waiting for a person are done and checked on `kachurun/automations-software-factories` at `8caa4d428`. The roles of an Organization, several assignees and the start from a task followed and are merged there at `bddfa0ac7`, then the ready automation Fix a bug and the common part of the integrations, with no service built in. All of it waits for the user to merge it into `next`. Git and pull requests through the GitHub App of the Organization (`CLO-1350`, [notes](github-access.md)) and the GitHub module with the ready automation Review a PR (`CLO-1357`, [notes](github-module.md)) passed two security reviews each and are merged too. Reading events, the team check, the checkout and replies were tried on the real GitHub with a repository webhook. Connecting through the App, its tokens and its events were checked against a fake only and wait for the [settings of the App](github-live-try.md) and a deployed Cloud. GitLab and Slack (`CLO-1358`, `CLO-1359`) need access from the user. The user approved the split and the start of the code on the same day (decision 52). The outcome and checks of each part are on its tasks. This file holds order, ownership and contracts.

How the first version was checked: the whole daemon suite (371 files) has no failure that the base `47b64b755` does not have, the other packages were run whole and their failures compared in the same way, the engine was killed at 208 points of one flow with a restart after each, and the flows ran live with Claude and Codex against a real Cloud with separate devices. The later parts were checked in the same way: the whole suites once more with everything together, two rounds of review for each part, and live with a real Cloud, two devices and Claude. After Fix a bug, the common part of the integrations and GitHub access were merged, every suite ran once more at `fbfb19edf` (396 daemon files, 10,387 app tests, all other packages): what still fails also fails on `next`, except one list of commands in a test, repaired in `5dea19e75`. `bundle` and `backend-web-app` were left out, since their setup builds the texts longer than their limit on this computer. Before Cloud on Postgres is upgraded (schema 52 to 58) take a `pg_dump`: the upgrade makes no copy there and cannot go back. Not checked: a pull request on GitHub, a push on a real phone, the macOS island, builds for macOS and Windows, a computer that really sleeps.

## The first version

Devices of the Organization are in it (51). The only trigger is the timer, beside starting by hand.

| Part | What can be tried | Needs | Tasks | Branch |
| --- | --- | --- | --- | --- |
| 1. Engine | `clowdy automation run --file flow.yaml`: agents and scripts, in order and at the same time, threads, done and stop, the reminder, cancel and restart. No Cloud and no screens | | `CLO-1352`, `CLO-1354` | `kachurun/automations-engine` |
| 2. Devices of the Organization | Pick a device and see whether it is ready. Start one chat there as the Automations account, which everyone in the Space can open | | `CLO-1348` | `kachurun/automations-account-access` |
| 3. Storage and timer | A saved automation starts by itself every N minutes on the chosen device. Versions, on and off, not verified | 1, 2 | `CLO-1351`, `CLO-282` | |
| 4. Screens | List, graph with settings, run page | 3 | `CLO-1353` | |
| 5. Editing by an agent | "Make an automation that..." in a chat, with the skill | 3 | `CLO-1368` | |

Parts 1 and 2 go at the same time, and so do 4 and 5. `CLO-1360` checks the first version as a whole.

Each part brings its own commands:

| Part | Commands of `clowdy automation` |
| --- | --- |
| 1 | `check`, `run --file`, `runs`, `run-get`, `log`, `cancel`, `retry`, and inside a run `done` and `stop` |
| 2 | `devices`: the devices of the Organization and whether each is ready |
| 3 | `list`, `get`, `new`, `save`, `history`, `on`, `off`, `delete`, `run <name>`, `again` |
| 5 | None. The skill, the confirmation in the chat and "Change by chat" beside the graph |
| Integrations | `reply` |

## Later parts

Each can be done without the others, once the first version works:

| Part | Tasks |
| --- | --- |
| Waiting for a person everywhere: one list, the phone, push. Before it a question shows where chats that wait show today | `CLO-1356` |
| Git and PRs through the Organization's own GitHub connection instead of the device's | `CLO-1350` |
| Roles of the Organization, several assignees | `CLO-1141`, `CLO-1349` |
| Start from a task | `CLO-285` |
| Integrations: the common part (done), GitHub (the code is done, the live try of the App waits), then GitLab and Slack | `CLO-1355`, `CLO-1357`, `CLO-1358`, `CLO-1359` |

## How the pieces fit

- Cloud stores automations as JSON and listens to the timer. It sends "start this run" to the chosen device and keeps a short copy of the run: the state and result of each step, links to PRs, the question. Cloud needs no access to a repository.
- The device keeps the whole state of a run and goes on without Cloud, as agent-written workflows do. A start that is sent twice runs once (`backend/worker/worker.ts:264-292`).
- Git works with what the device has. A member's chat on a shared device already pushes and opens PRs with the Git, `gh` or GitHub App of that device (`daemon.ts:312-317`, `536-540`), and repositories are cloned the same way (`git/cloneEngine.ts:501-548`). The PR comes from the GitHub account of the device, and the setup says which one.

## Contracts between parts

- **The document** has one definition and one validator in `packages/protocol/src/automations.ts`, made by part 1 and used by Cloud, the device, the commands and the screens. Parts 3 to 5 extend it, and never make a second one.
- **The engine** takes a checked document, the folder, the trigger data, who the run acts as and a run ID given by the caller. The same run ID never starts twice. It tells about progress through one listener, so part 3 can send a copy to Cloud. It does not know who called it.
- **The account**: part 2 gives one function that says who a run acts as on a device, and the rule that opens its chats to the Space. The engine marks the chats of a run with the run ID, and part 2 does not change the engine.
- **Database versions**: part 1 owns the next version of the device database, part 2 the version 53 of the Cloud schema, part 3 what comes after both.

## Rules for every part

- Work stays on `kachurun/automations-software-factories` and its sub-branches until the user asks to bring it to `next`.
- Every Cloud table works in SQLite and Postgres. Compatibility with older app versions is not needed.
- Parts 2, 3 and 5 get an independent security review, since they change who can start work on a device. Part 1 gets a review of correctness.

## Needed from the user

- Before the live try of GitHub: the settings of the App and of the server in [github-live-try.md](github-live-try.md), on a deployed Cloud. The private repository `reforma-ai/clowdy-automations-test` is there for it
- Before GitLab: a GitLab test project
- Before Slack: a Slack app and a test workspace

## Risks

- Part 2 changes who can read chats. A mistake exposes private work, so nothing builds on it before its security review.
- Whoever writes in an automation chat directs an agent with full rights on that device.
- "Anyone" gives strangers the same. The warning informs and does not protect.
- Agents decide how many rounds they need, so a run can go in circles. Its time limit is the only guard, and the run shows its tokens and cost.
- Checks are the agent's own words. The project's test command and CI are the facts beside them.
- An agent can ignore a finding or a failed test that was told to it. Only a Script that stops the run, CI and branch protection cannot be talked past.
- Lanes that change the same code can conflict when brought together.
- Terms of AI providers for unattended use of subscriptions were not checked.
