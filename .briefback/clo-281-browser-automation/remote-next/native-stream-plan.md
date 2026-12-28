# The Mac app's own Browser tabs on the web

**Feature:** CLO-1078, part of CLO-544. The web lists, shows and controls the tabs that are open in the Clowdy app on a Mac. The user chose this on 2026-12-28 over a second Chromium on the Mac, so sign-ins and open pages are shared.

## Research

The [prototype](../research/native-stream-fixture/README.md) drove the real `BrowserViews` and `BrowserAgent` in an isolated Electron 45 profile on macOS 27.3 arm64.

| Question | Result |
| --- | --- |
| A tab on show | 700×500 page as a 1400×1000 JPEG of about 10 KB. Click to frame 8–17 ms in the main process. Unicode text arrives. The window does not take focus |
| A hidden tab | No frames by itself. In the invisible host window agents already use, about 94 frames a second, also with the app's window hidden or minimized. Click to frame 19–44 ms |
| Another size | A hidden tab takes the viewer's size and the tab on show keeps its own. A tab on show changes in the app as well |
| An agent in the same tab | Electron allows one debugger per page. The viewer works over the agent's session while the agent clicks, observes and takes screenshots. The end of the agent's lease detaches the session, and the viewer has to attach again |

These figures leave out the relay, the network and the web client. The code shows one more conflict that the prototype did not reach: an agent that opens a tab a viewer attached to first is refused with `debuggerUnavailable`.

## Decisions

- Reuse the hosted stream, its relay operation and its viewer. `HostedTab` talks to a browser through a narrow pipe. An attached desktop tab becomes a second implementation of that pipe.
- The app opens a socket of its own on its daemon (`packages/protocol/src/desktopTabs.ts`). Browser control keeps its socket, message sizes and pace.
- The app passes on only the DevTools methods in the contract. It owns Emulation, so a viewer cannot resize a tab that is on show. A device size the user picks in the toolbar is shared by both windows, as it is one tab.
- One session per tab, shared by the size, the viewer and the agent. Whoever arrives or leaves does not end the others.
- Deliberate input from the web in a tab an agent controls pauses the agent, as input in the app does. Mouse moves do not.
- Closing a tab in the web closes it in the app. Leaving the panel only ends the viewing.
- A page that asks to stay is left without a question when a viewer on another device leaves or reloads it, as in the hosted browser. Closing its tab is refused, and the web says so. A person who closes it in the app is still asked.
- A watched tab is drawn also while the Mac's display is off or locked.
- Local files and other pages that are no web address are listed without address and title, and cannot be attached.
- Machine owner only, as the hosted browser is. The Browser switch in the device's settings turns this off too.
- A device whose app is closed answers `closed`. A Linux device without the app keeps its hosted browser.

## Stages

- [x] Prototype and contract. CLO-1078. `a03caf74b`
- [x] **App:** serve the tabs. Owns `apps/desktop/src/main`. CLO-1084. `dcea767a6`, `53d29571a`
- [x] **Daemon:** list, open, attach and close, and stream an attached tab. Owns `apps/daemon`. CLO-1085. `0bb04acdb`
- [x] **Web:** the tab strip of the device's tabs and their live page. Owns `packages/app`. CLO-1086. `dae7a06dc`, `314fa91c9`, `2f6531d6c`
- [x] **Integration:** the three together through an enrolled relay, an independent review and a visual check. Depends on the others. CLO-1087. [Check and results](../research/native-stream-check/README.md)

The first three build on the contract alone and run in parallel.

## Not included

Tabs that browse through another device, downloads, file choosers, sound and the clipboard of the Mac.
