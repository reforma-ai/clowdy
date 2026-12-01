# System activity outside the window

Explanation of the current global activity indicator and what a macOS menu-bar item or Windows notification-area icon would have to reuse. Snapshot 2026-12-01, `next` at `2b2358b9`, clean tree. No `.codegraph/` directory, so CodeGraph was skipped and the notes come from the source.

## Question and scope

`CLO-433` asks whether people can choose to show the global agent activity indicator in the macOS menu bar, and what the equivalent is in the Windows notification area. The indicator must keep its active and unread meaning, stay useful outside the main window, and open the matching chat. The default and the exact menu interaction are not chosen here.

Covered: the compact cross-space data from `CLO-385` and `CLO-400`, the title-band menu, Electron's one-window lifetime, how live data would reach a system icon, where a setting can persist, disconnect and a remote daemon, keyboard access, menu-bar space, and the Windows overflow. `CLO-400` is in Review. This tree already contains that menu.

## Summary

The indicator is a pill in the window's title band, after Back and Forward. The renderer builds it from a compact block on the root snapshot, the one global event feed, and two pieces of state that exist only in this app's `localStorage`: which successful completions have been seen, and which composers hold an unsent draft. The main process has no tray icon and no copy of that state.

While the window's page is alive, including hidden, minimized, or covered, that renderer can push the same view to a system icon. After the page is destroyed it cannot. Closing the window on macOS destroys the page and leaves the app running. Closing the last window on Windows quits the app. An icon that outlives the window needs another client of the feed and a store for seen marks and drafts that the main process can read. Leaving Windows quit behavior as it is, and showing the icon only while a window exists, does not require that.

The menu people use today is a React Aria menu. An unread row has a broom that marks the completion seen and leaves the menu open. Electron's native tray menu is a list of text items and cannot host that second control. Reusing the menu means a small window under the icon. Replacing it with a native menu drops the broom, the dots, and the "menu stays open" behavior.

A macOS status item is an icon in a bar the person can hide, rearrange, and remove. The menu-bar screenshot from this machine on 2026-12-01 is already full of status items, so a long title fights for room. Windows documents that a newly added notification-area icon starts in the overflow, and only the person promotes it. That is how the platform works. It is not evidence about how often people look there.

## Topic pages

- [activity-data.md](activity-data.md) — snapshot, feed, what counts, unread, reconnect
- [activity-menu.md](activity-menu.md) — badge, popover, space dots, the two screenshots
- [process-lifetime.md](process-lifetime.md) — window, quit, remote daemon, throttling, settings
- [system-icon.md](system-icon.md) — Tray, space, overflow, accessibility, ranked next steps

## Important files

- `apps/daemon/src/domain/snapshots.ts` — `activitySnapshot`
- `packages/protocol/src/events.ts` — `ActivitySnapshot`, optional on `RootSnapshot`
- `apps/daemon/src/http/routes.ts` — `GET /v1/snapshot`, `GET /v1/events`
- `apps/desktop/src/renderer/stores/ActivityStore.ts` — rows and counts
- `apps/desktop/src/renderer/stores/RootStore.ts` — feed, reconnect, `activity.open`
- `apps/desktop/src/renderer/stores/UiStore.ts` — seen completions
- `apps/desktop/src/renderer/features/chats/existingChatJournal.ts` — drafts that hide a completion
- `apps/desktop/src/renderer/shell/ActivityStatus.tsx` — badge and menu
- `apps/desktop/src/renderer/shell/TitleBand.tsx` — where the badge sits
- `apps/desktop/src/renderer/shell/ProjectSelect.tsx` — per-space dots, a wider unread rule
- `apps/desktop/src/main/index.ts` — one window, quit, which daemon the page is given
- `apps/desktop/src/main/security.ts` — `windowOptions`; no tray and no `backgroundThrottling` override

## Open questions

- How long the icon must keep working: while any window exists, after the macOS window is closed, or after the Windows window is closed.
- Whether preserving the indicator includes today's gap: a run that is queued, blocked, or waiting on a question does not light the badge.
- Native tray menu, or the existing popover in a window positioned from the icon.
- Where the placement setting lives if the main process must know it before a page loads.
- Whether a hidden or covered window still applies activity events promptly. Not measured.
- Whether macOS itself hides a status item that does not fit. The Apple pages read for this pass describe the person's settings and hiding the whole bar.
- Windows 11 overflow, click, and keyboard behavior on a real machine. The notes cite Microsoft and Electron. Nothing was clicked on Windows.

## Assumptions and limits

- Renderer tests executed: `ActivityStore.test.ts`, `ActivityStatus.test.tsx`, `ProjectSelect.test.tsx`. Vitest 5.1.0, 42 passed, exit 0, about 4.5 s, from `apps/desktop`. Daemon `test/projects.test.ts` was read and not re-run. The app was not launched.
- Electron's Tray and BrowserWindow pages were fetched on 2026-12-01 from `/docs/latest`. The dependency is Electron 45.2.1, released 2026-10-31 ([release notes](https://releases.electronjs.org/release/v45.2.1)). The tray tutorial fiddle is labeled 45.5.0. The 45.2.1 notes do not mention Tray changes. `electron.d.ts` in this checkout was not opened.
- Dock badges, toast notifications, and taskbar overlay icons were not traced. They are different surfaces from the menu bar and the notification area.
