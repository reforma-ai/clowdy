# Automations: what the app reads and changes

The contract of part 3 (`CLO-1351`, `CLO-282`) for the screens and the commands. The types, the routes and who may call them are in `packages/protocol/src/automationStore.ts`, and this page says how to use them.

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
- `wait` says what it waits for: its turn, the device with the time Cloud gives up, or a person.
- Cancel can take a while. Until the device has stopped, the run has `cancelRequestedAt`. From `cancelRequestedAt + AUTOMATION_CLOSE_AFTER_MS` (one minute) a second cancel closes the run in Cloud as `cancelled` with `note: 'may_still_run'`, so offer it then under words that say so.
- `note` is something to know beside the state, to translate. `report_unreadable`: the device told something Cloud cannot read, and what is shown may be older. `may_still_run`: closed in Cloud, and maybe still at work on the device.
- A pull request has `url` or `text`. Only `url` is a link. `text` is an address that is not `https` or not on the Git host of the folder, or one where Cloud does not know that host: show it as plain text and never make a link of it.
- `automation.version` and `automation.name` of a run that waits can still change: it takes the newest verified version when it starts.
- `failure` is a reason of Cloud's own, to translate. `error` is text of an agent, a script or the check of the device. An error of Git, of the system or of the engine comes in general words, such as `The device could not prepare the folder`, and the whole one stays on the device.

## Chats, logs and answers

**Everyone with access to the Space can read the chats and the logs of a run, whoever started it and whoever owns the device.** A script that prints a secret shows it to all of them. The page of a run and the form of an automation have to say that everyone with access to the Space can read its chats and logs.

They stay on the device and need it online. They go through `/v1/machines/:machineId/spaces/:space/automations/daemon/v1/`, the way for members of the Space, with `device.machineId` and `projectId` of the run:

| What | Route of the daemon |
| --- | --- |
| The chat of a step | `chats/:chatId/items`, and the events as in any chat |
| The log of a step | `automation-runs/:run/steps/:step/log?tail=200`. This part opens it to members |
| An answer to a question | The command `run.answer`, from the card in the chat |

An answer while the device is offline is not in this part. The app shows the question and says that the device is offline.

## Live changes

As with tasks, the app asks `GET .../automations/revision` every 3 seconds while it is visible (`AUTOMATIONS_POLL_MS`). `automations` and `runs` are two numbers: read again only what belongs to the one that changed. A run in the list has its own `revision`, so an open run is read again only when its number differs. `waitingRuns` and `notVerified` are for the Automations button.

`device.online` changes without a revision. Read the list again every 30 seconds while a run is active.

## Choices made here

- Runs that wait for a person count among the 3 at once. A schedule adds no run while an earlier scheduled one of the same automation waits in line or for its device. So neither a question nobody answers nor a device that is away for long builds a line, and a device that returns gets one run.
- Schedules of one automation that come at the same moment make one run.
- The hour to start counts from the planned time. For a run that stood in line it counts from its turn, and every run gets at least five minutes, for the time after Cloud was away.
- A run in line takes the newest verified version when it starts, with that version's device and folder, and records it. When the newest version is not verified at that moment the run ends with `automation_changed`. A start that has left for the device keeps its version, since the device may have it already.
- A run whose starter lost access to the Space before it began ends as `cancelled` with `starter_lost_access`. One that works already goes on.
- The second cancel closes a run also while its device is online, for a device that does not manage to stop it. The stop is kept until the device has written it down, and later reports of that run change nothing.
- At most 1000 finished runs of an automation are kept, beside the 90 days. The oldest go first, once an hour.
- At most four starts are on their way to one device at once. The others wait as `waiting_device`, and one that never left ends after its hour.
- At most 50 runs of an automation stand in line. The next start by hand is refused with `too_many`.
- Only a clear no of the readiness check holds a start back. Push and pull request access matter only when `work.result` needs them.
- A save without changes by an admin in person confirms the newest version, like any other save of theirs.
- A folder that leaves the Space ends the run that works in it with `access_lost`.
- Retry is refused with `run_state` while 3 runs of the automation work, and with `device_not_ready` when the device does not take the run.
- A document has to fit into the 256 KB of a request.
- Run by hand works for an automation that is off, so it can be tried first.
- Retry and Run again need the automation verified and not deleted, like every start.
- Retry works for a failed run only, as in the engine, and needs the device online.
- Turning off and saving stop no run that works. Each goes on by its own version.
