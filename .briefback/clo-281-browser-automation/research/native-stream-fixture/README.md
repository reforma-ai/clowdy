# Desktop tabs as a stream

Can a tab of the desktop app be shown and controlled from elsewhere without disturbing the app or an agent? Run `bun run.ts` from the repository's dependencies (about 30 seconds). It builds the real `BrowserViews` and `BrowserAgent`, and drives them over DevTools in an isolated Electron profile with a window outside the screen.

Run on 2026-12-28 at `dae7a06dc`, Electron 45, macOS 27.3 arm64, exit code 0:

- Tab on show: page 700×500, JPEG 1400×1000 at about 10 KB, ten clicks to a changed frame in 8–17 ms, `isTrusted` true, `Привет 👋` typed, no window focused.
- Hidden tab without a host: 0 frames in a second. In the background host: 94 frames a second, 93 with the window hidden or minimized, clicks in 19–44 ms. The selection in the app did not move.
- Size override: the hidden page took 1100×800 while the shown one stayed 700×500. The same override on the shown tab resized it in the app.
- Agent: the viewer received 66 frames over the agent's session while the agent clicked, took a screenshot and observed, all at one frame size. After the lease ended the session was detached and frames stopped until the viewer attached again.
- The last line, an agent that opens a tab the viewer holds, stopped at chat ownership and proves nothing about the debugger. `BrowserAgent` refuses a page with an attached debugger that is not the tab's own size session.

Times are inside the main process. The relay, the network and decoding in the web client are not in them. A continuously moving page was used for the frame rates.
