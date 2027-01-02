# Automations: what the app reads and changes

The contract of part 3 (`CLO-1351`, `CLO-282`) for the screens and the commands. The types, the routes and who may call them are in `packages/protocol/src/automationStore.ts`, and this page says how to use them. The routes do not answer yet.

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
- Cancel can take a while. Until the device has stopped, the run has `cancelRequestedAt`.
- `failure` is a reason of Cloud's own, to translate. `error` is text of an agent, a script or the check of the device.

## Chats, logs and answers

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

- Runs that wait for a person count among the 3 at once. A schedule adds no run while another scheduled one of the same automation still waits in line, so a question nobody answers does not build a long line.
- Run by hand works for an automation that is off, so it can be tried first.
- Retry and Run again need the automation verified and not deleted, like every start.
- Retry works for a failed run only, as in the engine, and needs the device online.
- Turning off and saving stop no run that works. Each goes on by its own version.
