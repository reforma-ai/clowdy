# Activity menu

## Summary

The global indicator is `ActivityStatus` in the title band, immediately after Back and Forward. It is a chip that opens a React Aria menu grouped by space. The space switcher has its own dots and a wider unread rule. Both read `ActivityStore`. Neither is a system menu.

## How it works

`TitleBand` (`apps/desktop/src/renderer/shell/TitleBand.tsx`) is the 44 px band. Order in the leading group: Back, Forward, `ActivityStatus`, then `RemoteIndicator` while a remote environment is in use. Search sits in the middle when a project's screen is showing. Usage badges sit at the trailing edge. The band is a three-column grid (`TitleBand.module.css`). The leading column is at least as wide as its contents, so a long pill takes space from the search field. Windows caption buttons overlay the trailing side. The page does not draw them. `windowChrome` in `apps/desktop/src/main/security.ts` uses a hidden title bar on macOS and Windows, height 44.

`ActivityStatus` hides itself when status is `ready` and both counts are 0, unless the popover is already open. Loading and unavailable stay on screen. The accessible name is `Agent activity: <label>`.

| Ready state | Label | Chip | Icon |
| --- | --- | --- | --- |
| Loading | `Loading activity` | neutral | steady dot |
| Unavailable | `Activity unavailable` | neutral | steady dot |
| Agents, no unread | `1 agent` or `N agents` | success | pulsing dot (`status="running"`) |
| Unread, no agents | `N unread` | neutral | steady dot, class `unreadDot`, painted with `--color-primary` |
| Both | `N agents, M unread` | success | pulsing dot |
| Open while empty | `No activity` | neutral | steady dot |

The word Idle is not used. `ActivityStatus.test.tsx` asserts the unavailable label and the absence of Idle.

The popover (`ActivityPopover`) is `placement="bottom start"`, width `19rem`, scroll `min(70vh, 34rem)`, `aria-label="Agent activity"`. The menu `aria-label` is `Activity`. One section per space that has rows, headed by the project icon and name. Empty spaces are omitted. Each row is a `MenuItem`:

- Chat rows use `AgentMark`. Sub-agent rows use the `Robot2` icon. Indent is `depth` times `--spacing-20`.
- A working row has a success dot labeled `Working`. An unread row has a warning dot labeled `Unread completion`. A context row has no dot.
- Activating a row closes the popover and calls `activity.open`. A sub-agent passes `runId`. A chat does not.
- An unread row also has a broom, `Mark <title> completion seen`. Pointer and mouse release are stopped so the row does not activate. The mark is deferred with `setTimeout(0)` so the row stays mounted through the click. The menu stays open. The test "keeps the menu open when an unread completion is dismissed" covers that.
- Tab on a menu item moves focus to the broom. Shift-Tab on the broom returns to the item.

Keyboard: the test "opens the activity list from the keyboard" focuses the chip, sends Enter, and ArrowDown from the first item lands on the next row. That is happy-dom, not VoiceOver or Narrator.

`ProjectSelect` is a separate surface. For a ready space it appends `Agents working` and `Unseen completed chats` to the row label and draws a success dot and a warning dot. Both can show. While `activity.status` is not `ready`, the dots are omitted, so a reconnect does not leave stale dots. Test: "hides stale Space activity while reconnecting". The yellow dot follows `space.unread`, which includes a completed thread the global badge does not count.

## Screenshots

Both files were read on 2026-12-01. They are pictures of this machine, not measurements of every screen.

`…/att_01M8SMHQGP392HQK8C5WKD982W/Screenshot 2026-12-01 at 17.25.41.png`

The Clowdy window's title band. Traffic lights, then Back and Forward, then a green pill whose text is `3 agents, 1 unread`. That matches the mixed ready state: success chip, pulsing dot, both counts. The space switcher below reads `clowdy`. The open chat is `Feature plan`. The pill sits in the custom title band, not in the system menu bar.

`…/att_01M8SMKDKHS5344GC63VZPE6Y1/Screenshot 2026-12-01 at 17.26.36.png`

The system menu bar on the same Mac, about a minute later (the menu clock reads 5:26 PM). Status items already on the bar include a grid, a blue dot, `60 599,39 USD`, a circle, a face, `7m`, sound, Wi-Fi, two clocks (Montevideo and Kaliningrad), battery, and `PY`. This is evidence that this bar had little free room for a wide text item. It is not a sample of other Macs.

Full paths:

- `/Users/bionic/Library/Application Support/Clowdy Dev/daemon/attachments/att_01M8SMHQGP392HQK8C5WKD982W/Screenshot 2026-12-01 at 17.25.41.png`
- `/Users/bionic/Library/Application Support/Clowdy Dev/daemon/attachments/att_01M8SMKDKHS5344GC63VZPE6Y1/Screenshot 2026-12-01 at 17.26.36.png`

## Relevant files and modules

- `apps/desktop/src/renderer/shell/ActivityStatus.tsx`
- `apps/desktop/src/renderer/shell/ActivityStatus.module.css`
- `apps/desktop/src/renderer/shell/ActivityStatus.test.tsx`
- `apps/desktop/src/renderer/shell/TitleBand.tsx`
- `apps/desktop/src/renderer/shell/TitleBand.module.css`
- `apps/desktop/src/renderer/shell/ProjectSelect.tsx`
- `apps/desktop/src/renderer/shell/ProjectSelect.test.tsx`
- `apps/desktop/src/renderer/shared/StatusDot.tsx` — pulse when `status` is `running`
- `apps/desktop/src/main/security.ts` — 44 px hidden title bar

## Constraints

- The broom is a second control on the row, with its own name and a focus move that the tests lock. A flat native menu item does not have that control.
- Context rows navigate. They must not be counted.
- The pill's text is a sentence fragment (`3 agents, 1 unread`). The title band can grow. A menu-bar status item cannot borrow the search field's space.
- The popover is `app-region: no-drag` so it can be used inside the draggable title band. A system menu does not need that. A window used as a popover does.

## Open questions

- VoiceOver and Narrator behavior of the current popover. The tests drive happy-dom keyboard events only.
- How wide the pill gets with a large count, and when it collides with search or the Windows caption buttons. Not measured in a window.

## Assumptions and limits

- The component tests were executed (part of the 42). The screenshots were viewed. The running app was not driven.
