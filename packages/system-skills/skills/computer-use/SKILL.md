---
name: computer-use
description: Open and interact with websites in Clowdy's embedded browser or control a local macOS app through Clowdy's computer CLI. Use for browser or visible application interaction, not ordinary web search.
---

# Computer use

For a request to open or interact with a website, use Clowdy's embedded browser when available. Honor an explicit request for another browser. Use web search normally for finding information; this skill does not replace search. Prefer a suitable connected app or purpose-built API when it completes the requested task.

Run `clowdy computer js` in the agent shell. If `clowdy` is not on PATH, use `"$CLOWDY_CLI"` with the same arguments. The command needs the current Clowdy agent session and a connected desktop. If it reports that computer use is unavailable, remote control is refused, or access is denied, report the limitation or use another authorized route; do not bypass the refusal.

Use a short title in the user's language and JavaScript as code. Bindings persist across calls in the same chat until 30 minutes idle. A failed call keeps them; a timeout or cancellation resets them. A top-level `let` or `const` may be declared again in a later call, and a `return` as the last statement gives the result like a final expression; a `return` before the end is refused. Existing browser pages stay open. For example:

```bash
clowdy computer js --title 'Open the page' --code 'let page = await cua.createBrowserTab("iab", "https://example.com/")'
clowdy computer js --title 'Read the page' --code 'await page.getAXState()'
```

Use `cua.listTabs()` and `cua.getTab(id, {browser: 'iab'})` to return to a tab, or `cua.getTab({url}, {browser: 'iab'})` for a unique URL. Initial binding includes an observation when available. Request a fresh accessibility state after actions and use its current numeric references. Use screenshots and coordinates when needed, then verify the result. Browser navigation follows Clowdy's site approvals; an approval or handoff is not a reason to bypass a refusal.

On macOS, `cua.listApps()` and `cua.getApp(name)` select native apps. Only windows on the current desktop are visible: an app with `windows=0` may have its window on another desktop (Space, for example fullscreen), minimized or hidden, so call `await app.activate()` to bring it forward, which can switch the user's desktop, or ask the user to bring it here, instead of retrying. Open an app that is not running with `await cua.launchApp(name)` (an installed app's name or bundle ID, `{waitSeconds}` up to 30), then select it with `cua.getApp`. The user's app and foreground policy can refuse either call; report a refusal, do not work around it. Screenshot coordinates apply to the selected window; input may be refused if its identity or focus cannot be verified. Native control is unavailable remotely and some methods and options are unsupported. Native paste delivery is not yet verified; browser secondary accessibility actions are unsupported. An error or an unconfirmed input is not proof of an action; report a blocker if the requested result cannot be verified.

Call `await app.getAXState()` or `await app.getScreenshot()` to observe an app; `await app.click(index)` and `await app.click([x,y])` act on the latest state or screenshot. Use `app.typeText(text)`, `app.pressKey(key)` and `app.scroll(target, direction, distance)` when supported: distance is 1 to 100, and `{pixels: n}` with screenshot coordinates scrolls further. A page area that scrolls on its own takes the wheel when the pointer is over it, so aim at an empty margin of the page. A tab has the same observation and click methods, while tab typing takes an element index or `null` first: `await page.typeText(null, 'text')`. Observations emit their output unless `{emit: false}` is supplied; an emitted accessibility tree is cut at 16000 characters, and the returned value is whole, so search it in the script. Use `nodeRepl.write(value)` for other text output or `await nodeRepl.emitImage(bytes)` to emit screenshot bytes explicitly.

The CLI saves emitted screenshots to a temporary path. Read the returned path with an available image-reading tool, then run `clowdy computer cleanup --path <path>`. Do not assume the provider can read images: report the limitation if it cannot.

## Browser tool

If the Clowdy `browser` tool is listed and the computer CLI is unavailable, call it with a short `title` and JavaScript `code`. Each call has a fresh sandbox, but the controlled tab and page state persist for the run. Start with `await tab.attachSelected()` to attach the currently selected browser tab in this space (web page or local file), or `await tab.goto('https://example.com/'); return await tab.getAXState()` to open a URL. Return a value or call `log(value)` to see text. Read a fresh state before using numbered refs; a successful action may include a diff. `tab.getAXState({mode: 'interactive', full: true})` requests a full interactive view.

Use `tab.click(target)`, `tab.typeText(refOrNull, text)`, `tab.pressKey(refOrNull, key)`, `tab.setValue(ref, value)`, `tab.scroll(target, direction, pages)`, `tab.wait(ms)` and `tab.screenshot()` as needed. A target is a ref, `[x,y]` or `{x,y}`; coordinates are viewport CSS pixels. `tab.setViewport({width, height, mobile?, deviceScaleFactor?})` draws the page at a device size (200 to 3840 px; `mobile: true` adds touch and a mobile user agent), `tab.getViewport()` reads it and `tab.resetViewport()` returns to the panel's size; coordinates stay in the page's own pixels. The tool returns requested screenshot images directly when supported. For authentication or CAPTCHA, use `tab.requestUserTakeover(reason, message)` and end the turn. Respect pauses and approval decisions.
