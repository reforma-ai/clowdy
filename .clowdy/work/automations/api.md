# Automations: what the app reads and changes

The contract of part 3 (`CLO-1351`, `CLO-282`) and of waiting for a person (`CLO-1356`) for the screens and the commands. The types, the routes and who may call them are in `packages/protocol/src/automationStore.ts`, and this page says how to use them.

## Lists and one automation

- `GET .../automations` has everything a row needs: name, on or off, triggers, device and folder, the next time, the last run, and `problem` when it cannot start. Verified means `verifiedVersion === version`.
- `GET .../automations/:id` adds the document for the graph and `changes` since the last verified version. Each change names a step by its ID and its path, so the graph can mark it. `fields` has the values before and after.
- Names in a document become IDs when it is saved. Later the document is given with today's names, so a renamed device breaks nothing.

## Editing

1. Keep the `version` you opened. Use `POST .../check` while the person types. It returns every problem with its path, and the changes since the newest version.
2. Save with `PUT` and `baseVersion`. `409` with `newer_version` means somebody saved first: show their version, and do not save over it unasked.
3. A save by an admin in the app is verified at once. Confirm is `POST .../verify` with the version on the screen. Put back is a `PUT` with `fromVersion: verifiedVersion`, and it makes a new version.

Show these actions by role. Admins edit, confirm, switch and delete. Everyone with access to the Space runs, cancels, retries and runs again.

## Runs

- `GET .../automation-runs?filter=active` and `filter=finished` are the two parts of the main screen. Both have pages.
- Cloud has the state, the steps with their short results, the question, links to PRs, tokens and cost, so these work while the device is offline. `device.online: false` on a run that works means that its state is the last one known, from `reportedAt`.
- `wait` says what it waits for: its turn, the device with the time Cloud gives up, a person, or the device to take an answer.
- Cancel can take a while. Until the device has stopped, the run has `cancelRequestedAt`. From `cancelRequestedAt + AUTOMATION_CLOSE_AFTER_MS` (one minute) a second cancel closes the run in Cloud as `cancelled` with `note: 'may_still_run'`, so offer it then under words that say so.
- `note` is something to know beside the state, to translate. `report_unreadable`: the device told something Cloud cannot read, and what is shown may be older. `may_still_run`: closed in Cloud, and maybe still at work on the device.
- A pull request has `url` or `text`. Only `url` is a link. `text` is an address that is not `https` or not on the Git host of the folder, or one where Cloud does not know that host: show it as plain text and never make a link of it.
- `automation.version` and `automation.name` of a run that waits can still change: it takes the newest verified version when it starts.
- `failure` is a reason of Cloud's own, to translate. `error` is text of an agent, a script or the check of the device. An error of Git, of the system or of the engine comes in general words, such as `The device could not prepare the folder`, and the whole one stays on the device.

## Starting from a task

Rules and reasons are in [task-trigger.md](task-trigger.md).

- **Form.** A trigger `{ type: 'task', when: { status, labels, priority, assignees } }`, each an optional list. Leave out a field without values. Statuses and labels come from `GET .../tasks` (the board), people and roles in one list from `GET .../assignees?include=roles` (`ASSIGNEES_WITH_ROLES`). Send IDs or names, and for an assignee best its `assigneeKey` (`user:<id>` or `role:<id>`). The document comes back with names, or with the ID (for an assignee the key) where two things share a name, so match a value by ID first and then by name without regard to case. Without any condition `check` says `no_conditions` at `triggers[n].when`. A value that is gone is `unknown_status`, `unknown_label` or `unknown_assignee` at its own path.
- `problem: 'condition_missing'` means that one field of a task trigger has no value left. `nextRunAt` stays and Run works, so show it as a warning.
- `problem: 'trigger_broken'` means that a task trigger could not be read or its last start failed inside Cloud. Tasks go on working. Show it as a warning with the advice to turn the automation off and on.
- `problem: 'unreadable'` means that the stored document cannot be read. The row has no triggers and no place, and the document is empty (`triggers: []`, `flow: []`). Turning on and Run are refused with `document_invalid`. Turning off, saving, restoring an earlier version and deleting work.
- **Turning off** answers the automation with `endedRuns`, the number of runs that it cancelled: those that a trigger started and no device has. It is there also as 0, and absent when turning on. Runs on a device and runs by hand go on.
- **Run with a task.** `POST .../automations/:id/runs` with `{ task }`, an ID or a key. It works for every automation. One with only task triggers needs it: `409` with `task_needed`, so open the picker at once. An archived task is refused with `invalid`.
- **Run again** repeats with the same task, and is refused with `task_missing` when the task was deleted.
- **Links.** `run.task` has `id`, `key` and `title`. With `deleted: true` show the last known words without a link. `GET .../automation-runs?task=<id or key>` has the runs of a task for its page, with pages and filters as usual. For a deleted task give the ID.
- `trigger.type` is `task`, `trigger.when` has the conditions that fired in the names of that moment, `trigger.by` is whoever changed the task, and `trigger.causedBy` is the run whose agent did it.
- New reasons in `failure`: `replaced`, `task_missing` and `switched_off` on a `cancelled` run, `line_full`, `chain_limit`, `place_missing` and `limited_agent` on a `failed` one. `limited_agent` is a task that an agent without full permissions changed: `trigger.by` has the agent, and Run again by a person starts it. A replaced run that is on a device has `cancelRequestedAt` until it has stopped.

## Connected services and starts from their events

The types and the routes are in `packages/protocol/src/integrations.ts` (`IntegrationRoutes`), and [integrations.md](integrations.md) says how real services fit. GitHub is built in where the server has its App, and `services` is empty elsewhere. The app then shows nothing of this section.

**Connections, in the settings of the Organization**

- `GET .../integrations` has `services` and `connections`. Show the page when one of the two has something in it. Every member gets the ID, the service and the name of a connection. `account`, `address` and `lastEventAt` are there for administrators only. The list of changes of an automation is the exception: it names the account of a connection that was replaced, to everyone who sees the automation.
- The form to connect is drawn from `services[n].fields`: `label`, `hint`, `optional`, and `secret` for a field that is typed hidden. The words come in the three languages of the app. Send `POST` with `{ service, name?, fields }`. Without `name` the connection is called as the account is. Cloud asks the service first and keeps nothing when it refuses. Its words are in the error.
- A service with `signIn` has no fields. `connectAt[service]` is the page where an administrator connects it in the browser. Read the list again when the window gets the focus.
- What was typed never comes back, secret or not. To change a token, disconnect and connect again.
- After connecting show `address`, since some services need it pasted into their own settings. It is the public address of Cloud (`CLOWDY_BACKEND_PUBLIC_URL`, otherwise the address the request came to).
- **Check** is `POST .../check`. `{ ok: false, message }` is an answer and not an error. `lastEventAt` says whether events arrive at all.
- **Disconnect** is `DELETE`. Events stop at once, and automations that name the connection get `problem: 'connection_missing'`, so name them in the confirmation. `told: false` means that the service did not answer: say that what was set up there has to be removed by hand.
- Only an administrator in person connects, checks, finds and disconnects. An agent and a device are refused. A personal Organization cannot connect services.
- A connection whose service is not in `services` belongs to a Cloud that was built with it. It can only be disconnected.

**The trigger form**

A trigger is `{ type: 'event', connection, on, when?, who_can_start? }`.

1. Choose the connection. Send its ID or name. The document comes back with the name.
2. Choose the event from `triggers` of its service, by `label`. Send its `id` as `on`. With `once: true` say that it starts once for each subject.
3. Draw a row for each of `conditions`. `values` is `text` for any words, or `find` for a search: `GET .../find?for=<trigger>.<condition>&text=<part of the name>`. Keep what was found as `{ id, name }`, so a rename in the service changes nothing. The ID decides and the name is only what somebody wrote beside it, so the list of changes shows both, for people too. Any value of a field is enough, and every field that has values must fit. Leave out a field without values. One with `required` has to have some.
4. **Who can start**: `team` (also when it is left out), `{ people: [{ id, name }] }` found with `for=people`, or `anyone`. With `anyone` keep this warning next to the choice, and not only while saving: "Anyone can start it, so the text and the code of strangers reach an agent with full access to the device" (`automation_who_anyone_warning`). `check` gives it too, as the warning `anyone_can_start`, and the list of changes shows who can start on its own row.

A trigger with `repository` hears only of the repository of `where.folder`, or of the first folder of the Space. When that is none of the connected account, the problem is `foreign_repository` at `where.folder`. Show `write` to copy and `hint` as it is.

Cloud checks the trigger by the same description, so errors come at the paths of the fields. `unknown_connection` and `ambiguous_connection` are at `connection`, and `unknown_service` means that this Cloud is built without it.

`find` is for administrators, as editing is. An agent cannot search, so it writes an ID it was told or asks the user.

**Runs**

- `trigger.type` is `event`, and `trigger.event` has the service, the name of the connection, the event, the conditions that fired, the name of the person, their text and the subject with its title and link. Strangers wrote these words: show them as plain text. Only an `https` address is given as a link.
- `trigger.outsider: true`: whoever started it is not known to be on the team. Everything the run makes counts the same.
- `failure: 'starter_unknown'`: the service did not say whether the person is on the team, or did not say who it was. It is also there when something was opened by a run of an outsider, or while one works and nobody knows who opened it. The run is kept as failed, and Run again by a person starts it.
- Somebody who is known and may not start it leaves no run. Otherwise strangers could fill the list.
- `trigger.outsider` and the depth of the chain also come from what the event is about. Whatever somebody writes about a pull request that a run reported, the new run keeps the mark of that run and is one deeper than the newest run about it. Somebody of the team can still start it. After five in a row the next one is kept with `chain_limit`. Run again by a person begins a new chain, and so does the first event after the last run about it ended more than an hour ago. Refused starts do not count. An event with an address waits up to ten seconds while a run of an outsider works, since the run may have made what the event is about and not have said so yet.
- With `chat: same` every run after one of an outsider in that chat has the mark too.
- A connection with the name of one that is gone is another connection. The list of changes has it as a change of `connection` with the account in brackets, and with the ID when the account has the same name as well.
- Loops, the line, the chain of starts, `chat: same` and replacing are those of a start from a task, with the subject (a pull request, a thread) in the place of the task.
- **Reply.** An agent of the run posts with `clowdy automation reply` to where the run came from: to the subject of the event, or as a comment to the task. A run by hand or by a schedule has nowhere, and the command says so (`no_subject`). A run that was cancelled, or that Cloud gave up, is refused with `run_state`. One that succeeded or failed by itself can still reply, since people go on in its chat. When the service did not answer in time the reply may be there: the message says so, and the same words are refused for this run until Cloud restarts. The same words within five minutes after a success are not posted again and get the first answer.

## Chats, logs and answers

**Everyone with access to the Space can read the chats and the logs of a run, whoever started it and whoever owns the device.** A script that prints a secret shows it to all of them. The page of a run and the form of an automation have to say that everyone with access to the Space can read its chats and logs.

They stay on the device and need it online. They go through `/v1/machines/:machineId/spaces/:space/automations/daemon/v1/`, the way for members of the Space, with `device.machineId` and `projectId` of the run:

| What | Route of the daemon |
| --- | --- |
| The chat of a step | `chats/:chatId/items`, and the events as in any chat |
| The log of a step | `automation-runs/:run/steps/:step/log?tail=200`. This part opens it to members |
| An answer in the chat | The command `run.answer`, from the card in the chat |

## Waiting for a person

**Answer.** `wait.for: 'person'` with a `question` has a card on the page of the run. Send the answer with `POST .../automation-runs/:run/answer`, with words for every question by its `id`. It works the same while the device is online and while it is away. Afterwards the run has `wait.for: 'answer'` with who answered and when. That lasts a moment when the device is online, and as long as it takes when it is away: show **Waiting for device** then.

- The first answer wins. `409` with `answered` carries `answer`: say who was first, and read the run again. `409` with `question_closed` means the run ended or asks something else.
- The card in the chat works as before, and the two never both count. When both were given, the one the device had first stays, and the other is `not_taken` in `answers` of the run.
- `answers` of a run says who answered what. Without `by` somebody answered on the device itself, or the device named a person without access to the Space.
- Several lanes can ask at once. The run then shows the first question, and the next one after the device has the answer.
- `wait.for: 'person'` without a `question` has no card. Show the chat, Retry where it applies and Cancel. Writing in the chat needs the device. A card with more than 20 questions comes this way too, and is answered in the chat.
- A question stays open when the device restarts, with the same `questionId`.
- `wait` can also be there while `state` is `running`, when other lanes work.

**Waiting for you.** `GET /v1/automations/waiting` is the list of one person over all Spaces, for the computer and the phone. Every row has its run, so nothing else is needed to show and open it. While the app is visible ask `GET /v1/automations/waiting/revision` every 3 seconds, and read the list when `revision` differs. `count` is the number for the badge. It counts every run that waits and at most the newest 100 failures. A device that goes away or comes back changes this revision too.

- The people of the task are called, otherwise whoever started the run. A schedule calls nobody. Everybody with access to the Space sees `waitingRuns` on the Automations button.
- A failed run leaves the list when it is retried, when a later run of the same automation about the same task succeeds (for a run without a task, a later one without a task), when its task is deleted or when the person takes it off with `POST /v1/automations/waiting/:run/dismiss`. That is for this person only. Only a row of the kind `failed` can be taken off.
- `failures` counts what one row stands for, and `run` is the newest of them: the failures of the schedules of one automation, those about one task, or the starts from tasks that failed for one reason before any work. Dismiss takes off all of them up to that run. When the newest leaves in another way, the row stays with the next one.

**Push.** Cloud sends it to the phones and installed web apps of the person who is called, 30 seconds after the run began to wait or failed and when that is still so. Its title is the name of the automation, its text is the one of every chat ("needs attention", "failed") and the Space stands beside it. It never has words of a question or an error. The choices for chat notifications apply.

- `automationRunOfPush(data)` tells a push about a run from one about a chat, and gives the Space and the run to open. Use it in the tap handler of the phone (`mobilePush.ts`) and of the web app (`sw.js`, which passes the two fields on). Ask it before anything treats `projectId` as a project.
- When the question is answered or the run ends, Android takes the notification away by itself. iOS and the web cannot, so the app removes what it shows for `chatId === run.id` when it opens the run or when the run left the list.

## Live changes

As with tasks, the app asks `GET .../automations/revision` every 3 seconds while it is visible (`AUTOMATIONS_POLL_MS`). `automations` and `runs` are two numbers: read again only what belongs to the one that changed. A run in the list has its own `revision`, so an open run is read again only when its number differs. `waitingRuns` and `notVerified` are for the Automations button.

`device.online` changes without a revision. Read the list again every 30 seconds while a run is active.

## Choices made here

- Runs that wait for a person count among the 3 at once. A schedule adds no run while an earlier scheduled one of the same automation waits in line or for its device. So neither a question nobody answers nor a device that is away for long builds a line, and a device that returns gets one run.
- Schedules of one automation that come at the same moment make one run.
- The hour to start counts from the planned time. For a run that stood in line it counts from its turn, and every run gets at least five minutes, for the time after Cloud was away.
- A run in line takes the newest verified version when it starts, with that version's device and folder, and records it. When the newest version is not verified at that moment the run ends with `automation_changed`. A start that has left for the device keeps its version, since the device may have it already.
- A run by hand whose starter lost access to the Space before it began ends as `cancelled` with `starter_lost_access`. One that a trigger started does not depend on whoever changed the task. One that works already goes on.
- The second cancel closes a run also while its device is online, for a device that does not manage to stop it. The stop is kept until the device has written it down, and later reports of that run change nothing.
- At most 1000 finished runs of an automation are kept, beside the 90 days. The oldest go first, once an hour.
- At most four starts are on their way to one device at once. The others wait as `waiting_device`, and one that never left ends after its hour.
- An answer is checked when it is given and again when it goes to the device. Somebody who lost access to the Space in between directs no agent any more: the answer is dropped and the question is open again.
- A cancel wins over an answer that has not reached the device.
- At most 50 runs by hand of an automation stand in line. The next start by hand is refused with `too_many`.
- `git` of a run is `organization` when Git and pull requests go through the GitHub connection of the Organization, and `device` when they use the sign-in of the device. It is absent before the device took the run and without a repository.
- Warnings at `work.result` are `result_no_repository`, `result_merge_not_allowed` and `result_not_possible`. They stop no save.
- The readiness is asked with `folder`, the ID or the name of the folder the work is in, or empty for the first one. Without it every folder of the Space has to be fine.
- Only a clear no of the readiness check holds a start back. Push and pull request access matter only when `work.result` needs them.
- A save without changes by an admin in person confirms the newest version, like any other save of theirs.
- A folder that leaves the Space ends the run that works in it with `access_lost`.
- Retry is refused with `run_state` while 3 runs of the automation work, and with `device_not_ready` when the device does not take the run.
- A document has to fit into the 256 KB of a request.
- Run by hand works for an automation that is off, so it can be tried first.
- Retry and Run again need the automation verified and not deleted, like every start.
- Retry works for a failed run only, as in the engine, and needs the device online.
- Turning off and saving stop no run that works, and turning off cancels those of triggers that no device has. Each goes on by its own version.
