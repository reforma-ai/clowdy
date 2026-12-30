# Usage Statistics Kept as Totals, Synced Through Clowdy Cloud

**Goal:** Settings > Usage shows the past year. A device keeps totals instead of a journal of events, and the totals of every device of an account are in Clowdy Cloud, without personal data.

**Tasks:** `CLO-1174`. The page itself is `CLO-1170` (`b84d446f8`).

## What is there today

- `activity_events` (`CLO-803`) gets a row per message, run, status transition and usage report: 20,225 rows and 6.3 MB in 12 days, 59% of it transitions nobody reads. Added up by day, Space, agent and model it is 182 rows.
- `GET /v1/usage` adds the events up on each read. All time over 500K synthetic events blocks the daemon for 0.5 to 3.5 s.
- Branch `feat/cloud-activity` (`CLO-804`) sends raw events to the cloud and removes the local journal. It is not merged, and this plan replaces it.

## Decisions

Asked for by the user:

- Totals by day for three months, by month before that, and a view of the past year.
- The totals sync to the cloud without personal data, status transitions or texts.

- Totals go to every backend a device is paired with, whoever runs it. Clowdy Cloud alone was the first choice, and the user asked for this one.
- The page shows its tiles and chart with zeros when nothing could be read, under the message that says why.

Taken from the recommended answers after the question card ran out of time. **The user has not confirmed them:**

- Sync is on by default. One switch for the account is on the Usage page, and switching it off deletes the totals in the cloud.
- A Space leaves the device only as the ID of a Space of that cloud. Local Spaces become one row without a name.
- The raw events are deleted once they are folded, and none are written after that.

Technical:

- A total is keyed by period (`2026-12-30` or `2026-12`), Space, agent and model. The current month and the three before it are kept by day.
- The day is the device's own calendar day at the moment of the event. A server in UTC counts an evening in New York as the next day. A day that has not begun for the reader counts as today.
- A device names its totals with a random ID that is not tied to anything. The page uses it to leave out the cloud's copy of a device that answered itself.
- The cloud keeps one JSON value per account, device ID and period, with a digest. The device asks for the digests and sends the periods that differ, so nothing is remembered about what was sent, and a lost request or a cleared cloud repairs itself. A month replaces its days.
- The backend checks every field of what it takes and refuses unknown ones, so no text can get in.
- Known limit: a data folder copied to a second computer keeps the ID of the first, so in the cloud each overwrites the other. Telling them apart would count a device twice after it is paired again.
- The totals of a device belong to the account that owns the machine. They stay when the machine is removed.

## Stages

### Stage 1: The daemon keeps totals

**Depends on:** None. **Tasks:** `CLO-1175`. **Commits:** `250e794e5`. **Owns:** `apps/daemon/src/db`, the callers of `recordActivity`, `packages/protocol/src/usage.ts`

- [x] Complete
  - [x] Migration folds the events and drops them
  - [x] Months older than three are folded once a day
  - [x] `GET /v1/usage` answers from the totals

### Stage 2: Clowdy Cloud keeps the totals of an account

**Depends on:** Stage 1. **Tasks:** `CLO-1176`. **Commits:** `50f3bb710`. **Owns:** `apps/daemon/src/backend`

- [x] Complete
  - [x] Schema 47 for SQLite and PostgreSQL
  - [x] Routes for the device (digests, periods) and for the person (read, switch)
  - [x] The daemon sends what differs, to Clowdy Cloud only

### Stage 3: The page shows the past year and the devices that are away

**Depends on:** Stage 2. **Tasks:** `CLO-1177`. **Commits:** `262077a39`, `cd229f691` and the review fixes after them. **Owns:** `packages/app/src/features/settings/usage`, i18n, README, CHANGELOG

- [x] Complete
  - [x] The period of 12 months
  - [x] Cloud totals stand in for devices that did not answer
  - [x] The switch, with what is sent said beside it

## Checks

Focused daemon, backend (SQLite and PostgreSQL), protocol and app tests, typecheck and Biome. The migration on a copy of the real database with the sums compared before and after. Screenshots of the page. An independent review.
