# An automation starts from a task

`CLO-1347`, part `CLO-285`. Types and routes are in `packages/protocol/src/automationStore.ts` and `automations.ts`. How the screens use them is in [api.md](api.md).

## The trigger

```yaml
triggers:
  - type: task
    when: { status: [To do], labels: [bug, crash], priority: [urgent, high], assignees: [Alice, Code] }
```

Each field is a list. Any value of a field is enough, every field that has values must fit, and an empty or absent field does not matter. Without any value the document is refused (`no_conditions`). Statuses, labels and assignees are written by name or ID and kept by ID, so a rename changes nothing. Assignees are people of the Space and roles that can be assigned to tasks, in one list. When nothing that a field names is left, the automation has the problem `condition_missing`: the other triggers and a start by hand go on.

## When it starts

A task that did not fit and now does starts a run in the transaction that changes the task. A new task counts as one that did not fit. One change starts an automation once, also when several of its triggers fit. An archived task never fits.

| How a task changes | Starts |
| --- | --- |
| Create, by a person, an agent or a command | Yes |
| Update of status, labels, priority or assignees, by anyone | Yes, when it begins to fit |
| Update of anything else, comments, files, links, claims | No |
| A label is renamed, or deleted | No. A deleted one can only end a fit |
| A role of the Organization is renamed, switched off or removed | No. The tasks keep it |
| Archive, unarchive, and the cleanup by age | No |
| Delete. Tasks inside move up | No |
| Import of tasks or of a whole Space | No |
| The automation is turned on, confirmed or saved | No |

The app has no other way: undo, drag on the board and the batch actions are updates one by one. A task that moves to another Space is made there and deleted here.

**Who may start.** A person always does. An agent does when its chat has full permissions, which is the same check as for `clowdy automation run` (decision 70). Otherwise the start is kept as a `failed` run with `limited_agent`, which a person starts with Run again. The task is changed in both cases.

**A fault never stops a task.** Triggers that cannot be read are skipped, and each start is written in a savepoint, so its failure undoes only that start (decision 73). The automation then has the problem `trigger_broken` until the next start works, or until it is turned off and on, which writes its triggers anew. The log has the ID of the automation and the name of the error, no text of a task.

Every write in Cloud waits for the one before it, so of two changes at once the second sees the first. A change sent again after a lost answer, with its key, changes nothing and starts nothing.

## The run

- **Subject.** With `chat: same` a task has one chat and worktree. A new start for the same automation and task replaces the earlier run: one that no device has ends as `cancelled` with `replaced`, and one on a device is stopped. `overlap: cancel` does the same. Otherwise both work.
- **Line.** Three at once, as before. Up to 500 starts by tasks wait in line (`MAX_TASK_RUNS_IN_LINE`). The next one is kept as a `failed` run with `line_full`, with its task, so it is seen and Run again starts it. Runs by hand have their own 50.
- **No place.** A start whose device, folder or role is gone is a `failed` run with `place_missing`.
- **Task.** The run keeps the last known key and title. Deleting a task cancels runs that no device has (`task_missing`) and leaves the others. Moving and archiving cancel nothing.
- **Off.** Turning the automation off cancels its runs that a trigger started and no device has (`switched_off`). Runs on a device and runs by hand go on (decision 71).
- **Who started it** is whoever changed the task. The run does not depend on their access later (decision 72). For a change by an agent of the Automations account it is nobody, and `causedBy` names the run.
- **Who is called:** all people among the assignees who have access to the Space, otherwise whoever started the run, otherwise nobody. A role is nobody to call. New people of a task take over its runs that wait, and a failure stays with those who were told of it. When somebody assigned loses the access while a run waits, the next look of the loop calls the others. Each failure is open by itself, and the list counts them when it is read: failures about one task are one row, and starts that failed before any work are one row for each automation and reason, with one push while the row is there. When the newest leaves, the next one stands for the rest. A success mends the failures about the same task, and deleting the task ends its failures.
- **Agents** get the key, the title and the conditions that fired, marked as data, and read the rest with `clowdy task get`. There is no address of a task yet, so they get no link.

## Loops

A change made by a run never starts the same automation on the same task. Any other start it causes is one deeper, and the sixth in a chain is a `failed` run with `chain_limit`. A start by hand from a chat of a run counts too.

Cloud finds the run of a change by the device that asks and the chat it names. The device also names the run of the chat, or of the nearest chat above it that has one (`x-clowdy-automation-run`), which counts when Cloud sent that run to this device. So a thread that opens after the run ended is still part of it. Without that word Cloud looks for the chat in the reports of the runs, threads included, and a chat stays the run's after the run ended. When it does not know the chat and the owner of the chat is the Automations account, the change counts as made by every run that works on that device for the Organization.

**A chat after its run.** A chat stays part of its run when the run has ended and a person goes on working in it. What its agent changes counts as the run's:

- The same automation does not start again on the same task.
- On another task, or for another automation, it starts one step deeper.
- From a chat of the fifth run in a chain nothing starts. The start is kept as a `failed` run with `chain_limit`.

A change that a person makes on the board starts the automation as always, and so does Run again.

**Where this ends.** The chat, its owner, its run and its rights (`x-clowdy-chat-rights: full`) are headers written by the device. Cloud checks that the run belongs to the device, and nothing else of them. A device that lies can leave the run out, and then the chain begins anew, or say that a limited agent has full rights. An agent cannot do that through its commands, and one that can read the credential of the device has more than a task trigger gives. A token for each run would close this. A device that does not know the two newer headers sends none: its agents count as limited.

## Devices

A device that does not know this start refuses it, and the run fails as `start_refused`. No released device runs automations yet.

## Cost

Every change of a task reads the task triggers of its Space that are on, and nothing when status, labels, priority and assignees stay as they were. Measured through the API on one computer, the middle of 150 changes:

| | No automations | 200 with a task trigger | 200 with a schedule |
| --- | --- | --- | --- |
| SQLite, another title | 2.7 ms | 2.4 ms | 2.5 ms |
| SQLite, a status that starts nothing | 2.3 ms | 2.8 ms | 2.3 ms |
| Postgres, another title | 15.6 ms | 7.4 ms | 7.1 ms |
| Postgres, a status that starts nothing | 8.5 ms | 14.5 ms | 7.4 ms |

The numbers of Postgres moved by as much between equal runs, since the computer had other work. One change that starts all 200 at once took 0.4 s in SQLite and 0.8 s in Postgres, and other writes wait for it.

## Not here

Assigning a role starts nothing by itself, it only can be a condition. Clowdy does not move the status of the task with the run yet.
