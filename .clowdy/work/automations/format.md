# Automations: document, commands and skill

How an agent reads, creates, changes and runs automations. Part of the [specification](spec.md). The user asked for this to be settled now: everything the interface changes or starts must also be possible through `clowdy`, so an agent can do it.

## One document

An automation is one document. Cloud stores it as JSON, the form and the graph edit it, and the command line shows it as YAML, because instructions are long texts. There is no second format and no graph coordinates: the picture is always drawn from the document.

- On or off is not in the document, and neither is verified or not.
- Each step has a stable `id`. Renaming a step or moving it keeps the `id`, so a change is shown as a change and not as a removal and an addition.
- A `task` trigger has `when` with lists of `status`, `labels`, `priority` and `assignees`: any value within a field, every field that has values. At least one value is needed. See [task-trigger.md](task-trigger.md).
- An `event` trigger names a connected service, the event, its conditions and who can start. It is described below.
- Devices, folders, roles, statuses, labels, people and connections are written by name and checked by Cloud. An ambiguous name is an error that lists the choices.
- Secrets never appear in it.
- Comments in YAML are not kept.

```yaml
name: Fix a bug
triggers:
  - type: task
    when: { status: [To do], labels: [bug] }
  - type: manual
where: { device: build-server, folder: clowdy, checkout: new worktree, chat: same }
work: { ask: true, tests: true, result: pull request }

flow:
  - agent: lead
    name: Orchestrator
    do: |
      Find the cause and fix it. Fix small things yourself and give large ones to threads.
      If it is a question and not a bug, answer in the task and end the run.
      If the solution is disputable, ask a person.

  - script: tests
    run: bun run test --affected
    if_fails: { tell: lead }        # or: stop

  - parallel:
      - agent: code-review
        role: Review
        thread_of: lead
        do: Check the changes. Fix obvious bugs yourself, return what is disputable.
      - agent: security
        role: Security
        thread_of: lead
        do: Check access, secrets and input. Change nothing, return a list.

  - agent: close
    continue: lead
    do: |
      Close the findings. Ask the reviewers again if much has changed, three rounds at most.
      When all is clean, run the tests and open a PR. Otherwise open a draft PR and ask a person.
```

The same blocks for a bug from Slack. What can stand in `on` and `when` comes from the module of the service, so the words of Slack are an example until it is built (`CLO-1359`):

```yaml
triggers:
  - type: event
    connection: Acme Slack
    on: message
    when: { channel: [{ id: C0123, name: bugs }] }
    who_can_start: team            # or: anyone, or: { people: [{ id: U0123, name: Ana }] }
flow:
  - agent: lead
    do: |
      Check whether this is a real bug.
      If not, explain why in Slack with `automation reply` and stop the run.
      If it is, create a task, link it, fix the bug and add a test.
  - script: tests
    run: bun run test --affected
    if_fails: { tell: lead }
  - agent: review
    role: Review
    thread_of: lead
    do: Check the changes. Return what is wrong to the orchestrator.
  - agent: deliver
    continue: lead
    do: Open a PR, and write its link in Slack and in the task.
```

Steps in a list run in order. A lane that is a list is a chain: `- [ {agent: ...}, {script: ...} ]`. An agent without `thread_of` and `continue` gets a root chat. `folder: own copy` gives an agent its own worktree, and later steps in its lane stay there.

The names of fields are settled in `packages/protocol/src/automations.ts` (part 1):

- Top-level: `name`, `description`, `triggers`, `where`, `work`, `limits`, `flow`
- First-version `triggers`: `type: manual` and `type: schedule` with one of `every: { minutes | hours }`, `days` + `at` + `timezone`, or `once` (+ `timezone` when `once` has no UTC offset). Other trigger types are added in later parts
- `type: event` with `connection`, `on`, `when` (optional lists by field, each value a word or `{ id, name }`) and `who_can_start` (`team` when it is left out, `anyone`, or `{ people: [{ id, name }] }`). Who can start belongs to the trigger, since one automation can listen to a closed channel and to a public repository. `anyone` gives a warning. The conditions are checked by the description of the service, in Cloud only
- `where`: `device`, `folder`, `checkout` (`new worktree` or `existing`), `chat` (`same` or `new`), `overlap` (`alongside` or `cancel`, where `same` cannot run `alongside`)
- `work`: `ask`, `tests`, `review` (boolean or `{ code, visual }`), `result` (`nothing`, `commit`, `push`, `pull request`, `merge`)
- `limits`: `run_minutes` (default 360, max 1440), `script_minutes` (default 30, max 180)
- `flow` items (1 to 30 total steps):
  - Agent: `agent` (stable step id), `name`, `do`, `role`, `thread_of`, `continue`, `folder: own copy`
  - Script: `script` (stable step id), `name`, `run`, `if_fails` (`stop` or `{ tell: <agent> }`), `timeout_minutes`
  - Parallel: optional `id`, `name`, `parallel` (2 to 5 lanes, each one step or a chain of steps)

**Checking.** One validator (`validateAutomationDocument` / `validateAutomationYaml` in `packages/protocol/src/automations.ts`, without Node or Bun dependencies) serves Cloud, the device, the form and the commands. It returns every problem at once with the line and the path, for example `flow[2].parallel[0].thread_of: no agent called "led" before this step`. It also returns warnings that do not block, such as `work.result: merge` or a repository without branch protection. Bun's own YAML writer puts long texts on one line with `\n` and its errors carry no useful line, so the `yaml` package is used.

## Commands

Each command of the group is declared once, and its flags, help and agent tool come from that, as for `clowdy task`.

| Command | Does | Interface |
| --- | --- | --- |
| `automation list`, `automation get <name>` | The list, and one document as YAML with its revision | Configure |
| `automation new [--from <ready or existing>]` | Prints a document to start from and saves nothing | New, ready automations |
| `automation check --file -` | All problems and warnings, changes nothing | Errors in the form |
| `automation save <name> --file -` | Saves a new or changed automation as not verified and returns the list of changes | Editing by chat |
| `automation history <name>`, `automation save <name> --from <revision>` | Who changed what. An old version comes back as not verified | History |
| `automation on <name>`, `automation off <name>` | The switch. Turning on works only for a verified one | Switch |
| `automation delete <name>` | Only one that was never verified. Others are deleted by people | Delete |
| `automation run <name> [--task <key>]` / `automation run --file <path>` | Starts it by hand (local YAML file in part 1, saved automation in part 3) | Run |
| `automation runs`, `automation run-get <run>`, `automation log <run> <step>` | Runs, the state of each step, the log | Runs, run |
| `automation cancel <run>`, `automation retry <run>`, `automation again <run>` | The same as the buttons (`again` in part 3) | Run |

Inside a run an agent also has `automation done "<result>"`, `automation stop "<reason>" [--failed]` and `automation reply "<text>"`. They work only for the run of its own chat.

Two things are on purpose not for agents: **confirming** a change and **answering** a question for a person. An agent can see what waits and say so.

Commands work in the shell of an agent's chat, as `clowdy task` does today. A plain terminal has no such commands yet.

## Not verified

Decided by the user (47): a change by an agent is saved at once and makes the automation **not verified**. Such an automation does not work until a person confirms it by hand.

- Nothing starts it, neither triggers nor Run. Runs that already work finish on their own snapshot. Events that come meanwhile are not made up for later, so the graph, the list and the Automations button show that it waits for a confirmation.
- The chat shows a card with the list of changes since the last verified version, Confirm, Put back and a link to the graph, where new and changed steps are marked. Put back restores the last verified version.
- Only an admin in their own session confirms, and never an agent. A change an admin makes in the interface is verified at once.
- There is no separate draft. Every save is a version, and one of them is the last verified.
- Agents may change automations only for an admin. Otherwise an agent of any member could stop a working automation. **Default**

Why an agent's change does not work at once:

- A Script runs on a shared device each time, so an agent misled by someone else's text in a PR could leave a command there for good.
- Cloud cannot tell for sure whose chat asks. A device sends its own token and names the owner of the chat in a header, and Cloud checks only that this person may use the device (`backend/tasks/context.ts:150-206`). With this status the worst result of a false name is a stopped automation and not a command that runs. Whether an agent can read the device's token was not checked.

Today an agent's request is refused wherever an admin is required, since only a signed-in client passes (`backend/settings.ts:34`). Commands need the effective user resolved as in `backend/mcp.ts:320-339`. A missing owner header falls back to the owner of the device, so here it must be an error instead. Requests from the Automations account can read and report, and cannot change automations. Automation commands do not use the offline queue that some task commands have, so a refusal is immediate.

## Skill

`packages/system-skills/skills/automations/`, listed to every agent of a chat like the others:

- `SKILL.md`, about 100 lines: when an automation fits and when a workflow script or an ordinary chat does, the order of work (read, change, check, save, tell the user what to confirm), the four blocks, whose thread an agent should be, what not to do
- `references/format.md`: each field, with limits
- `references/examples.md`: the ready automations and three changes to them. They run through the real validator in tests, as the workflow examples do

Rules it must teach:

- Start from a ready automation or the existing document, never from memory. Keep the `id` of steps.
- Prefer the smallest graph. The orchestrator can hand out work by itself, so a step is for what must always happen. Conditions, rounds and approvals are sentences in an instruction.
- Write instructions for an agent that sees only the task. Put the project's own test command in a Script.
- Ask the user about the device, who can start and where the result goes. Never choose "anyone" or merging unasked.
- After saving, say in plain words what has changed and that the automation does not work until it is confirmed.

## Where editing by chat happens

"Change by chat" on the graph opens an ordinary chat of the Space beside it, with the automation attached. Any other chat works too: "make an automation that…". It is not an automation chat and stays in the normal chat list. The graph updates as the agent saves.
