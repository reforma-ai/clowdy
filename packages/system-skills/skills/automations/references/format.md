# Format of an automation

Every field of the document, with its limits. An unknown field is an error, and `clowdy automation check --file <path>` lists all problems at once. Comments in YAML are not kept.

## Top level

| Field | Required | Value |
| --- | --- | --- |
| `name` | yes | Up to 120 characters, one of a kind in the Space |
| `description` | no | What it is for, up to 2,000 characters |
| `triggers` | yes | 1 to 10 triggers |
| `where` | to save it | The device, the folder and the chat |
| `work` | no | How careful the agents are and where the result goes |
| `limits` | no | Time limits |
| `flow` | yes | The steps, 30 at most with those inside `parallel` |

Whether it is on and whether it is confirmed is not in the document.

## triggers

`{ type: manual }` shows that people start it by hand. A schedule has one of three forms:

| Form | Example | Limits |
| --- | --- | --- |
| an interval | `{ type: schedule, every: { hours: 6 } }` | `minutes` from 1 to 1440, or `hours` from 1 to 168 |
| days of the week | `{ type: schedule, days: [mon, thu], at: "09:00", timezone: Europe/Madrid }` | `mon` to `sun`, a 24-hour `HH:MM`, a time zone by its IANA name |
| once | `{ type: schedule, once: "2027-03-01T09:00", timezone: Europe/Madrid }` | `timezone` unless the time ends in `Z` or an offset |

Quote times. An interval counts from the moment the automation is turned on or confirmed. Use days for a time of day. Times missed while a device was away give one run and not several.

A task of the Space starts it when the task begins to fit: `{ type: task, when: { status: [To do], labels: [bug, crash], priority: [urgent, high], assignees: [Alice] } }`. Each field is a list. Any value of a field is enough, and every field that is there has to fit. At least one value is needed. Assignees are people and the roles that can be assigned to tasks, by name. Priority is `urgent`, `high`, `medium` or `low`. Tasks that fit already when the automation is turned on, confirmed or changed start nothing. With `chat: same` in `where` each task has its own chat and worktree, and a new start for a task replaces the run that works on it. A run never starts its own automation again for the task it works on. That holds for its chats also after the run has ended, when the user goes on working in one: another task starts the automation one step deeper, and a chat of the fifth run in a chain starts nothing. To start it again on the same task, the user changes the task on the board or presses Run again. A task that an agent without full permissions changes starts nothing by itself.

An event of a service that the Organization has connected starts it with `type: event`:

| Field | Value |
| --- | --- |
| `connection` | The name of the connection. Required |
| `on` | The event, by the word the service has for it. Required |
| `when` | Conditions as lists by field. Any value of a field is enough, and every field that is there has to fit. A value is a word, or `{ id, name }` for something found in the service, such as a channel |
| `who_can_start` | `team`: who belongs to the team in the service. `{ people: [{ id, name }] }`: only these. `anyone`. Left out, `team` |

An admin connects services in the app, and you cannot list or search them. Change such a trigger from the document that is there, and ask the user for a name or an ID you do not have. Cloud checks these words when you save. With `anyone` the text and the code of strangers reach an agent with full access to the device, so choose it only when the user said so, and tell them this. With `chat: same` each pull request or thread has its own chat and worktree, as a task does.

## where

| Field | Value | Left out |
| --- | --- | --- |
| `device` | The name of a device, as `clowdy automation devices` lists it | Cloud refuses the save |
| `folder` | The name of a folder of the Space | The first folder of the Space |
| `checkout` | `new worktree`: each run gets its own copy and branch. `existing`: it works in the folder itself, among the user's changes | `new worktree` |
| `chat` | `new`: each run has new chats. `same`: a run goes on in the chat of the last one | `new` |
| `overlap` | When the last run still works: `alongside` runs both, `cancel` stops the last one | `alongside`, and `cancel` with `chat: same` |

`chat: same` with `overlap: alongside` is an error, as two runs cannot share a chat.

## work

| Field | Value | Left out |
| --- | --- | --- |
| `ask` | `true`: an agent may ask a person, and the run waits for the answer. `false`: it decides by itself | `true` |
| `tests` | Agents run the tests that fit the change | `true` |
| `review` | `true` for a code review, or `{ code: true, visual: true }` | no review |
| `result` | `nothing`, `commit`, `push`, `pull request` or `merge` | `nothing` |

These are instructions for the agents. What has to be certain is a `script`. Only the branch protection of the repository stops a merge, so `merge` gives a warning.

Every agent of the run is told `result`, threads too. When a later step delivers the work, say in the `do` of each agent before it: do not push and do not open a pull request.

## limits

| Field | Value | Left out |
| --- | --- | --- |
| `run_minutes` | 1 to 1440, work only and not the time a person is waited for | 360 |
| `script_minutes` | 1 to 180, for each script | 30 |

## flow

An item is an agent, a script or a parallel block. The id of a step has up to 64 lowercase letters, digits, hyphens and underscores, begins with a letter or a digit and is used once in the document. It never changes. `name` is what people see, up to 120 characters.

### An agent

| Field | Value |
| --- | --- |
| `agent` | The id. Required |
| `do` | The instruction, up to 32,000 characters. Required |
| `name` | The title of the step |
| `role` | An AI role of the Organization by its name, such as `Review`. It sets the agent and the model |
| `thread_of` | The id of an earlier agent: this one is a thread of its chat. Chats nest 3 levels deep unless the settings allow another depth |
| `continue` | The id of an earlier agent: this one goes on in its chat |
| `folder` | `own copy`: a worktree of its own, and the later steps of its lane stay there |

`thread_of` and `continue` exclude each other, and `folder` does not go with `continue`. Both name an agent that ends before this step: one higher in the flow or in the same lane, never one in another lane.

### A script

| Field | Value |
| --- | --- |
| `script` | The id. Required |
| `run` | The command, up to 16,000 characters, several lines are fine. Required |
| `name` | The title of the step |
| `if_fails` | `stop`, or `{ tell: <agent> }` with the id of an earlier agent. Left out, the nearest earlier agent is told, and with none the run fails |
| `timeout_minutes` | 1 to 180, instead of `script_minutes` |

Exit code 0 is success. A script works in the folder of the run with the rights of the device. Variables that look like secrets are removed, and `CLOWDY_CONTEXT` holds the path of a JSON file that says which run it is and what started it.

### Parallel

| Field | Value |
| --- | --- |
| `parallel` | 2 to 5 lanes. A lane is one item, or a list of items that run one after another |
| `id`, `name` | Optional |

Lanes share the folder of the run. When several lanes change files, give their agents `folder: own copy` and add a step after the block that brings the changes together. Without it you get a warning.
