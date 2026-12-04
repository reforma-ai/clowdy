# Notifications

> Keep the plan current through verification, review and commit.

**Goal:** Let people choose where activity appears, which chat events notify them and which sounds play.

**Approach:** Keep preferences on this computer, detect committed turn and attention transitions on the global feed, and deliver native notifications through a narrow desktop bridge. Bundle only the sounds retained by the user.

**Decisions**

- Show activity in the header or hide it. The macOS menu bar is a later task, CLO-433.
- Offer notifications for chats, chats and threads, attention only, or none.
- Let each sound be disabled or selected independently; defaults are notification-3 and notification-6.
- Notification scope filters both sounds and visual notifications. The user confirmed on 2026-12-03 that Chats excludes thread alerts and None silences all event alerts; this replaces the previous independent-sound behavior.
- A parent is complete only after its descendant work ends. The yellow unread mark and the completion signal share that underlying completion condition; reading clears the mark, and the open-chat sound switch remains independent.
- The switch for alerts in the focused open chat starts off and controls both notifications and sounds.
- Choose system notifications or in-app toasts. When a system notification fails, show the event as a toast when the window is focused; notification scope still applies.
- Do not resurrect sounds the user deleted.

## Stage 1 — Settings and delivery

**Depends on:** None.

- [ ] Complete
  - [x] Settings persist and apply without restart
  - [x] Completion state is shared with the yellow unread indicator and waits for descendant work, including silent and cancelled children
  - [ ] Completions and attention requests produce the configured notification and sound once
  - [x] Focus, thread filtering, reconnect and disabled settings behave correctly
  - [ ] Native notifications open the relevant chat

**Files:** desktop settings, activity feed, native IPC, protocol event and daemon turn completion; the user-selected sounds under `assets/notification`.

**Done when:** A checked candidate supports the settings and real user flow on macOS.
**Verify:** Focused tests, affected gate, candidate build and isolated app flow; record limitations.
**Verification:** The affected build, lint, typecheck and test gate passed. The macOS candidate built successfully. Synthetic Electron navigation and sound were checked, but macOS denied native notifications for the scratch Electron identity, so delivery and clicks in the packaged app remain to be checked.
**Commits:** `9ddf1df4`, `5e062022`, `2e30cada`, plus the merged completion foundation.

## Out of scope

- The macOS menu-bar indicator and menu; see CLO-433.

## Stage 2 — In-app delivery and focused chat

- [ ] Complete
  - [x] Persist a choice of system notification or in-app toast
  - [x] Fall back to a toast when a system notification fails or the shell cannot report failure details
  - [x] Apply the focused-chat switch to notifications and sounds
  - [x] Respect notification scope and provide navigation from the toast

**Verify:** Focused settings, IPC, notification and toast tests; desktop typecheck; affected gate; macOS candidate build. Check actual OS notification behavior when macOS permission permits.

**Commit:** `315b194c`

**Checks:** Focused notification and IPC tests passed (51 tests in independent review); desktop typecheck passed. The affected build, lint, typecheck and test gate exited 0 (10 tasks); the macOS shell package exited 0. The shell build overlapped the final server tests. In-app and real system notification display remain to be exercised in an actual window.

## Stage 3 — Test notifications and swipe dismissal

- [ ] Complete
  - [x] Default to in-app toasts without overwriting a saved choice
  - [x] Offer a system notification test and show a helpful in-app error on failure
  - [x] Dismiss shared toasts with a rightward touch or trackpad gesture without triggering their actions

**Verify:** Component gesture and desktop notification tests, typechecks, review and candidate checks. Check actual trackpad and macOS permission behavior where possible.

**Commit:** `b221c562`

**Checks:** Six component tests and 60 desktop tests passed, along with both typechecks, scoped lint, a synthetic macOS native scroll test and the macOS shell build. The settings screenshot was inspected. Actual trackpad and touch gestures and the macOS permission flow remain to be checked on a device. The native event and DOM wheel may not match when events are combined or input devices are mixed; older shells use the standard direction.
