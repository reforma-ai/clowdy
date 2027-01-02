# Automations: document, commands and skill

How an agent reads, creates, changes and runs automations. Part of the [specification](spec.md). The user asked for this to be settled now: everything the interface changes or starts must also be possible through `clowdy`, so an agent can do it.

## One document

An automation is one document. Cloud stores it as JSON, the form and the graph edit it, and the command line shows it as YAML, because instructions are long texts. There is no second format and no graph coordinates: the picture is always drawn from the document.

- On or off is not in the document. Applying a change never turns an automation on.
- Each step has a stable `id`. Renaming a step or moving it keeps the `id`, so a change is shown as a change and not as a removal and an addition.
- Devices, folders, roles, labels and connections are written by name and checked by Cloud. An ambiguous name is an error that lists the choices.
- Secrets never appear in it.
- Comments in YAML are not kept.

```yaml
name: Fix a bug
triggers:
  - type: task
    when: { status: [To do], labels: [bug] }
  - type: manual
who_can_start: team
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

Steps in a list run in order. A lane that is a list is a chain: `- [ {agent: ...}, {script: ...} ]`. An agent without `thread_of` and `continue` gets a root chat. `folder: own copy` gives an agent its own worktree.

The names of fields are a draft. Stage 3 fixes them together with the validator.

**Checking.** One validator in Cloud serves the form, the command and applying. It returns every problem at once with the line and the path, for example `flow[2].parallel[0].thread_of: no agent called "led" before this step`. It also returns warnings that do not block, such as a repository without branch protection. Bun's own YAML writer puts long texts on one line with `\n` and its errors carry no useful line, so the `yaml` package is needed.

## Commands

Each command of the group is declared once, and its flags, help and agent tool come from that, as for `clowdy task`.

| Command | Does | Interface |
| --- | --- | --- |
| `automation list`, `automation get <name>` | The list, and one document as YAML with its revision | Configure |
| `automation new [--from <ready or existing>]` | Prints a document to start from and saves nothing | New, ready automations |
| `automation check --file -` | All problems and warnings, changes nothing | Errors in the form |
| `automation draft <name> --file -` | Saves a draft of a new or existing automation and returns the list of changes | Editing by chat |
| `automation diff <name>`, `automation discard <name>` | Shows or drops the draft | List of changes |
| `automation history <name>`, `automation draft <name> --restore <revision>` | Who changed what. An old version comes back as a draft | History |
| `automation off <name>` | Turns it off at once | Switch |
| `automation propose <name> --on` or `--delete` | Asks an admin to turn it on or delete it | Switch, Delete |
| `automation run <name> [--task <key>]` | Starts it by hand | Run |
| `automation runs`, `automation run-get <run>`, `automation log <run> <step>` | Runs, the state of each step, the log | Runs, run |
| `automation cancel`, `retry`, `again <run>` | The same as the buttons | Run |

Inside a run an agent also has `automation end --done|--failed "<reason>"`.

One thing is on purpose not for agents: **answering** a question for a person. An agent can see that a run waits and say so.

Commands work in the shell of an agent's chat, as `clowdy task` does today. A plain terminal has no such commands yet.

## Draft and Apply

**Proposed, not confirmed by the user** (the question closed by itself): an agent prepares a draft, and an admin applies it with one press. Turning on and deleting work the same way. Applying at once, or a setting that allows it, are the alternatives.

- The draft appears in the chat as a card with the list of changes, Apply, Discard and a link to the graph, where new and changed steps are marked.
- One automation has one draft. It remembers the revision it started from. If the automation changed since, Apply is refused and the agent is told to redo the draft on the new one.
- Only an admin's own session can apply. A member's agent can prepare a draft for an admin to look at.

Why not at once:

- A Script runs on a shared device each time, so an agent misled by someone else's text in a PR could leave a command there for good.
- Cloud cannot tell for sure whose chat asks. A device sends its own token and names the owner of the chat in a header, and Cloud checks only that this person may use the device (`backend/tasks/context.ts:150-206`). A full shell on a shared device is enough reason not to treat that as an admin's decision. Whether an agent can read the device's token was not checked.

Today an agent's request is refused wherever an admin is required, since only a signed-in client passes (`backend/settings.ts:34`). Commands need the effective user resolved as in `backend/mcp.ts:320-339`. A missing owner header falls back to the owner of the device, so here it must be an error instead. Requests from the Automations account can read and report, and cannot draft. Automation commands do not use the offline queue that some task commands have, so a refusal is immediate.

## Skill

`packages/system-skills/skills/automations/`, listed to every agent of a chat like the others:

- `SKILL.md`, about 100 lines: when an automation fits and when a workflow script or an ordinary chat does, the order of work (read, change, check, draft, tell the user what to press), the four blocks, whose thread an agent should be, what not to do
- `references/format.md`: each field, with limits
- `references/examples.md`: the ready automations and three changes to them. They run through the real validator in tests, as the workflow examples do

Rules it must teach:

- Start from a ready automation or the existing document, never from memory. Keep the `id` of steps.
- Prefer the smallest graph. The orchestrator can hand out work by itself, so a step is for what must always happen. Conditions, rounds and approvals are sentences in an instruction.
- Write instructions for an agent that sees only the task. Put the project's own test command in a Script.
- Ask the user about the device, who can start and where the result goes. Never choose "anyone" or merging unasked.
- After a draft, say in plain words what will change and that it is not applied yet.

## Where editing by chat happens

"Change by chat" on the graph opens an ordinary chat of the Space beside it, with the automation attached. Any other chat works too: "make an automation that…". It is not an automation chat and stays in the normal chat list. The graph updates as the agent saves the draft.
