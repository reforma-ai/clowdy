# Personal Settings Follow the Account

**Goal:** A person sets a personal preference once and sees it on every signed-in device. Facts of one machine stay on that machine.

**Tasks:** `CLO-1103`

## Where a setting belongs

Ask what its right value depends on.

| It depends on | Kept in | Settings |
| --- | --- | --- |
| The screen, the window or the hardware in front of the person | The app, `localStorage` | Color theme, Space switcher, side rails (labels or compact), panel widths, what is open or folded, the last chat and Space, swipe to reply, microphone, Open with apps, notifications, link destinations |
| The computer the agents run on | Its daemon | Agent paths, sign-in, environment, permissions, browser access, sleep mode, thread and workflow limits, skills, MCP servers, folder setup, text and image providers. Drafts, read marks and chat order also live here (`CLO-857`) |
| The person | The account | Language, side panel order and behavior, Info blocks, mascot, composer and chat list display, Enter, recaps, idle context, new chat defaults, diff view, smart mode, hidden files in the tree, delegation roles, Autopilot profiles, worktree start, branch prefix, attribution, Sync after commit, archive retention |

The order of Spaces was in the account before (`PUT /v1/space-order`).

## Decisions

- One document of preferences per user on the backend that holds their personal notes (`personalHomeOf`). Values are opaque JSON under a name: a new interface preference needs no backend release, and each client normalizes what it reads, as it does with `localStorage`.
- The latest change of each name wins. A client sends only the names it changed, so two devices never overwrite each other's other settings.
- `localStorage` stays the first source, so the app starts at once, works offline and works signed out. A change made while the account cannot be reached is remembered and sent later.
- The first device to sync gives the account its explicit choices (`onlyIfUnset`). The others take them.
- Settings the daemon acts on stay in its database, which is its copy of the account's choice. The app writes the account's value to every connected device the person owns. A device that was offline catches up when a client of the person connects to it.
- Permissions never travel. They are cut from Autopilot profiles before the account gets them, and the daemon puts its own back when it takes a profile (`settings.takePreferences`): a client's copy of them can be old. A device whose daemon does not know the command keeps its own profiles and roles until it is updated.
- A tool restriction of a role (`deny`) travels with the role, and a device never loses one it has because of a choice made elsewhere. Lifting it is done on that device, and until then an edit of the roles there brings it back to the account.
- A person signed in to several backends has one account of preferences: the first one read, until they sign out of it. While it is away or its sign-in has run out, nothing is taken from another.
- A choice the account refuses (too large) stays on its device, and the person is told. A choice goes to the other devices once the account has it.
- In a Space linked to an account, a value nobody set on the backend is no policy: the daemon uses its own choice. Before, the backend's defaults replaced the choice made in Settings.
- A backend without the route (404) leaves everything as it was: each device keeps its own.

- The Theme section of Settings > Appearance (color theme, Space switcher, side rails) stays on each device, by the user's decision: a tablet, a phone and a computer look right in different ways.

## Stages

### Stage 1: Account preferences on the backend, and the device's own choice where no policy is set

**Depends on:** None. **Tasks:** `CLO-1104`. **Commits:** `10689597a`

- [x] Complete
  - [x] `GET /v1/preferences` and `PATCH /v1/preferences { values, onlyIfUnset? }` with limits, per user, clients only
  - [x] Archive retention and branch prefix of a linked Space fall back to the device when the source is `default`

### Stage 2: Interface preferences sync through the account

**Depends on:** Stage 1. **Tasks:** `CLO-1105`. **Commits:** `c4fdd93d4`

- [x] Complete
  - [x] A registry of followed storage keys, a store that pulls and pushes them, offline edits kept
  - [x] Every interface preference of the table reads itself again when the account changes it

### Stage 3: Agent and Git preferences follow the account to every device

**Depends on:** Stage 2. **Tasks:** `CLO-1106`. **Commits:** `5c587a197`, `d99d06a25` and the recheck after it

- [x] Complete
  - [x] A change made in Settings goes to the account and to each connected device the person owns
  - [x] A device that connects later takes the account's values, permissions stay its own
