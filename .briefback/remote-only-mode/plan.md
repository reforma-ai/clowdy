# Work only on other devices

Feature task: `CLO-1110`.

**Goal:** the user can switch work on this computer off, so the desktop app is a thin client of their other devices, like the web version.

## Settled

- One choice at the top of Settings → Cloud & Devices, "Where you work": this computer and other devices, only this computer, only other devices. It replaces the "Connect to remote devices" switch. It belongs to this computer, not to the account.
- "Only other devices" hides this computer everywhere and places no folders on it. Nothing is deleted and switching back restores it. The background service stays up and idle.
- It is disabled with a hint while an agent works here. Terminals and dev servers are closed on switching, with a question first only when one is running something.
- Remote access goes off with it. The confirmation says so, and there is no confirmation when there is nothing to confirm.
- No device, or all of them offline: the same screens as the web version.
- Personal Space chats run on any device, in every mode.

## Stages

- [x] **1. The mode** (`CLO-1111`)**.** Daemon: `settings.setLocalWork` refuses while busy, closes the terminals, stops the CI and pull request watchers from waking agents, survives a restart. Desktop main keeps the choice and tells the windows. App: `cloudOnly` keeps "no device here", a new `isWebPage` takes "runs in a browser".
- [x] **2. The setting** (`CLO-1112`)**.** "Where you work", its guard and confirmation, the way back from the sign-in screen, search entry. Depends on 1.
- [x] **3. Personal Space on any device** (`CLO-1113`)**.** Remove the desktop limit and check a Space with a folder without a repository.
- [x] **4. Check and review.** Rendered UI in both themes, independent review, focused suites, changelog and README.

## Verification

Daemon tests for the command and the watchers, app tests for a desktop window in the mode, screenshots of the setting and of the app with this computer off.

## Commits

- `78881be8c` stage 3: personal chats on any device. It took unfinished files of other work along, which `496249800` takes out again.
- Stages 1, 2 and 4 are in the commit that adds this line.
