# Clowdy on a phone: audit

Measured on 2026-12-27 in headless Chrome with touch emulation at 390 x 844, against the fixture renderer
(`apps/desktop` with `?fixtures=static`). It draws the same `packages/app` UI as `apps/web`, but with a local daemon,
so the signed-in Cloud states and a real phone (iOS Safari, on-screen keyboard) were not checked.

## Root cause

The shell is a row of resizable columns with minimum widths in pixels: chat list, chat (350), side panel (280, or
more for a tab with a tree) and the right rail (52). They need far more than 390, so the panel library squeezes all of
them. There is no phone layout: the shell has almost no width queries. Fixing it with media queries inside components
would spread conditions everywhere, because the columns are wrong, not their contents.

Most contents are fine once they have the whole width. Stretched to 390, Chat, Info, Tasks, the task page, Ask and the
Terminal frame laid out without changes, and so did the Appearance settings page.

All code opens tools through `ProjectUi.openSidePanelTab`, and `sidePanelOpen` and `sidePanelTab` say what is shown.
A second shell can draw that same state as full screens, and links from the chat keep working.

## Findings

Actions: hide, simplify, rework, fix, keep. The action is a proposal until `plan.md` records the decision.

| Piece | What is wrong at 390 | Action |
| --- | --- | --- |
| Shell columns | List, chat, panel and rail share 390 px | Rework: own mobile shell |
| Info panel | `alwaysShowInfo` opens it by default; the chat wraps at about one letter a line | Fix: never opens by itself on a phone |
| Chat list | About 80 to 130 px wide, titles cut to one or a few letters | Rework: own screen or drawer |
| Star card in the list | Its button runs over the edge of the column | Fix by width; check in the drawer |
| Title band | Back, forward, search, spaces and activity share the row; usage is already hidden under 480 px | Simplify: one bar |
| Right rail and mascot | 52 px of width all the time | Rework: tools menu; hide the mascot |
| Chat stream, composer | Fine at full width | Keep |
| Composer popovers (model, branch) | Fit and stay on screen | Keep |
| Changes | Diff and Source control side by side, about 240 and 150 px; toolbar overlaps in the narrow panel | Rework: one column at a time |
| Files, Docs | Editor (empty) beside a narrow tree | Simplify: tree, then the file, view only |
| Tasks list, task page | Fits; the task page leaves a strip of the list at the left | Keep, small fix |
| Tasks board | Columns run past the edge | Simplify: list view |
| Terminal | Frame fits; typing needs keys a phone keyboard lacks (Esc, Tab, Ctrl, arrows) | Decide |
| Browser | Not checked for a remote device; the fixture only says it is a desktop feature | Decide |
| Ask | Fits as a tool page; the floating window was not checked | Keep as a page |
| Settings window | 64 px inset on each side and a 224 px sidebar leave the page no width | Rework: list of pages, then the page |
| Settings pages | Appearance fits; the others were not captured at full width | Check each, fix |
| Dialogs | Fixed widths from 380 to 720 px in the code; Quick search clips its field and tabs | Rework once, in the shared Modal: bottom drawer |
| Shortcut hints | Quick search and tooltips show keys a phone has not got | Hide |
| Row actions on hover | Chat rows, group headers and folder rows show buttons on hover only; long press already opens context menus on the web | Fix: visible on touch |

## Not checked

- iOS Safari: zoom on focus of small text fields, safe areas, the keyboard over the composer, the edge swipe back.
- Signed-in Cloud, first device, organization and account pages.
- Dialogs other than Quick search, seen only in code.
