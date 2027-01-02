# An automation starts from a task

`CLO-1347`, part `CLO-285`. Types and routes are in `packages/protocol/src/automationStore.ts` and `automations.ts`. How the screens use them is in [api.md](api.md).

## The trigger

```yaml
triggers:
  - type: task
    when: { status: [To do], labels: [bug, crash], priority: [urgent, high], assignees: [Alice] }
```

Each field is a list. Any value of a field is enough, every field that has values must fit, and an empty or absent field does not matter. Without any value the document is refused (`no_conditions`). Statuses, labels and people are written by name or ID and kept by ID, so a rename changes nothing. When nothing that a field names is left, the automation has the problem `condition_missing`: the other triggers and a start by hand go on.

## When it starts

A task that did not fit and now does starts a run in the transaction that changes the task. A new task counts as one that did not fit. One change starts an automation once, also when several of its triggers fit. An archived task never fits.

| How a task changes | Starts |
| --- | --- |
| Create, by a person, an agent or a command | Yes |
| Update of status, labels, priority or assignees, by anyone | Yes, when it begins to fit |
| Update of anything else, comments, files, links, claims | No |
| A label is renamed, or deleted | No. A deleted one can only end a fit |
| Archive, unarchive, and the cleanup by age | No |
| Delete. Tasks inside move up | No |
| Import of tasks or of a whole Space | No |
| The automation is turned on, confirmed or saved | No |

The app has no other way: undo, drag on the board and the batch actions are updates one by one. A task that moves to another Space is made there and deleted here.

Every write in Cloud waits for the one before it, so of two changes at once the second sees the first. A change sent again after a lost answer, with its key, changes nothing and starts nothing.

## The run

- **Subject.** With `chat: same` a task has one chat and worktree. A new start for the same automation and task replaces the earlier run: one that no device has ends as `cancelled` with `replaced`, and one on a device is stopped. `overlap: cancel` does the same. Otherwise both work.
- **Line.** Three at once, as before. Up to 500 starts by tasks wait in line (`MAX_TASK_RUNS_IN_LINE`). The next one is kept as a `failed` run with `line_full`, with its task, so it is seen and Run again starts it. Runs by hand have their own 50.
- **No place.** A start whose device, folder or role is gone is a `failed` run with `place_missing`.
- **Task.** The run keeps the last known key and title. Deleting a task cancels runs that no device has (`task_missing`) and leaves the others. Moving and archiving cancel nothing.
- **Who started it** is whoever changed the task. For a change by an agent of the Automations account it is nobody, and `causedBy` names the run.
- **Who is called:** the people of the task who have access to the Space, otherwise whoever started the run, otherwise nobody. New people of a task take over its open calls. Repeated failures about one task are one row, and `line_full` and `chain_limit` are one row for the automation. A success mends the failures about the same task.
- **Agents** get the key, the title and the conditions that fired, marked as data, and read the rest with `clowdy task get`. There is no address of a task yet, so they get no link.

## Loops

A change made by a run never starts the same automation on the same task. Any other start it causes is one deeper, and the sixth in a chain is a `failed` run with `chain_limit`. A start by hand from a chat of a run counts too.

Cloud finds the run of a change by the device that asks and the chat it names. It knows the chats from the reports of the run, threads included, and a chat stays the run's after the run ended. When it does not know the chat and the owner of the chat is the Automations account, the change counts as made by every run that works on that device for the Space.

**Where this ends.** The chat and its owner are headers written by the device. A device can name another chat, and then the chain begins anew. In a Personal organization the chats of a run belong to the person, so a chat that no report has named yet, for a moment after it begins, looks like any chat of theirs. Both need a token for a run, which the headers do not have.

## Devices

A device that does not know this start refuses it, and the run fails as `start_refused`. No released device runs automations yet.

## Not here

AI roles among the assignees come with `CLO-1349`. Clowdy does not move the status of the task with the run yet.
