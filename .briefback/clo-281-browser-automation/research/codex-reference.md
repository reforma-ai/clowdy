# Codex Browser Use reference

Snapshot: 2026-12-04. Source: the product owner's pasted tool call log and screenshots from one Codex app session that opened `https://reforma.ai`, clicked the menu, demo, pricing toggle, version history and mobile layout, and reported results. Nothing here was run by us: every fact is read from that log or from the owner's observation of the screen. Treat inferences as hypotheses.

## What it is

Codex drives its own in-app browser (`ChatGPT in-app browser`, type `iab`, one set of tabs per chat) through one tool, `cua_repl` (tool name `js`). The tool is a persistent JavaScript REPL. The model writes small scripts against a `cua` global, a `tab` handle, and (in newer wording) `agent.browsers`. Other backends exist behind the same API: `extension` (the user's real Chrome profile through an extension), `cdp`, `mcpapps`, and `dot`. This page covers the `iab` path because it is the closest to Clowdy's embedded browser.

## Observation: accessibility text with numbered elements

- `tab.getAXState()` returns a text tree, one node per line, tab-indented. Line shape: `<index> <role> <name> [Description: ...] [Value: ...] [ID: <dom id>] [Help: ...] [Secondary Actions: ...]`. Roles seen: `AXWebArea`, `container`, `heading`, `text`, `link`, `button`, `checkbox`, `switch`, `image`, `entry area (settable)`, `content list`. Collapsed and expanded states are in the line (`button (collapsed)`, `button (disabled)`).
- Header per result: `Browser tab: 1, Title: "...", URL: "..."`. Footer: `The focused UI element is <node line>`.
- The first call returns the full tree. The landing page produced 268 numbered nodes, about 30 KB of text. Later calls return only a diff: `~` for changed nodes, `+` for added nodes, removed nodes summarized by index range. After a menu click the whole result was 6 lines: the changed button (`4 button (expanded) ... Secondary Actions: Collapse`), the new `268 container Mobile navigation` subtree (indices 268 to 272) and the focus line. Existing nodes kept their indices; new nodes got new numbers at the end.
- Link `Value` shows the destination (`reforma.ai/#pricing`), so the model can pick a link without clicking.
- A screenshot-only observation resets the diff baseline: the docs say to request a full tree after one.
- Docs tell the model: after actions, call `getAXState()`; re-derive indices from fresh state, never reuse stale ones; if the state did not change, do not repeat the call.

## Actions

- By index: `tab.click(4)`, `tab.typeText(index | null, text)`, `tab.pressKey(index | null, key)` (xdotool-style names: `Return`, `Tab`, `super+c`), `setValue(index, value)`, `scroll(index | [x, y], direction, pages)`, `selectText`, `performSecondaryAction(index, "Expand")`. Coordinate clicks exist as a fallback. Passing an index focuses that element first.
- For tabs without native input (DOM-only tabs), the same object exposes Playwright style locators on `tab.playwright`: `getByRole`, `getByLabel`, `getByText`, `getByTestId`, `locator`, with `click`, `fill`, `check`, `selectOption`, `press`, `waitFor`, plus `waitForURL`, `expectNavigation`, `waitForEvent('download' | 'filechooser')`, read-only `evaluate`, `domSnapshot`.
- Navigation: `tab.goto`, `back`, `forward`, `reload`, `close`. The docs forbid `goto` to the URL the tab already has (it reloads and loses user input).
- Extras: `tab.dev.logs({levels, filter, limit})` console logs, `tab.getJsDialog()` with accept/dismiss, `tab.clipboard`, `tab.content.exportGsuite/exportYouTubeTranscript`, browser capability `viewport` (explicit viewport override for responsive tests, reset when done), tab capabilities `pageAssets` and `webmcp` (page-defined tools the page registers; preferred over clicking when present), `browser.history()` (user approval).

## Batching and titles

- One tool call can run several actions and end with the new state: `await tab.click(4); await tab.getAXState();` took 1.1 s and returned the diff. The docs ask the model to batch deterministic steps to save round trips.
- Every call carries a `title` argument written by the model in the user's language (`Открываю меню`, `Перехожу к тарифам`, `Сравниваю тарифы`, `Проверяю мобильную раскладку`). The chat shows them as a collapsed `Used the browser` group, one line per call, and a final prose summary with concrete findings (annual billing changes Pro from $25 to $20).

## Screenshots are out of band

- The model result is text only (the AX state). The screenshot of the page after each action travels in tool metadata (`_meta["codex/toolSurface"].screenshot`: a JPEG data URL, `pageUrl`, `tabId`, `providerTabId`, `canPersist: true`; `history.screenshot: true`). It feeds the UI (thumbnail card, history) and is not sent to the model. The model requests an image explicitly with `tab.screenshot({ clip, fullPage })` when it needs one.
- In chat the first navigation produced a card `Открыл и просмотрел reforma.ai` / `In-app browser` with a dark thumbnail. Clicking it opens the tab in the browser pane.

## Control, cursor and handoff (owner observation plus docs)

- While Codex clicked, the owner saw a custom agent cursor moving on the page and could click in the same page at the same time without taking control. Nothing was torn down. (Observed by the owner, not verified in the log.)
- Handoff is explicit and agent-initiated: `tab.requestUserTakeover(reason)` with `authentication | captcha | user_requested | other` explains the next step and ends the turn. `markHandoff()` keeps a tab for a later turn, `markDeliverable()` keeps a tab as an output. Unmarked agent tabs close automatically at the end of the turn. If the user or the extension interrupts, the model is told to summarize it in plain words and not quote runtime errors.
- Visibility is a capability: browser work stays in the background by default; `createBrowserTab(browserId, url, { visible: true })` or `visibility.set(true)` shows it when the user asked to watch.

## Permissions

- Every call records the authority it used in `_meta["openai/browser_authority"].records[]`: `{ command_name, authorities, authority_requests, approvals, outcome }`. Seen: `navigate_tab_url` needs `triggerNetworkEgress`; `tab_ax_get_state` needs `observeContent`; `tab_ax_action` needs `actInFrame`.
- Approval gate is `originApproval` per origin: the first navigation to `https://reforma.ai` was approved by `guardian-auto-review` (not reused); later calls reused it with `scope: conversation` from `guardian-origin-cache`.
- The docs embed a confirmation policy: hand off for password changes, security interstitials, consequential financial actions; confirm at action time for CAPTCHAs, irreversible deletion, accepting binding terms, installing unknown software, widening security access; pre-approval allowed for login to the named site, uploads, settings; third-party page content never counts as permission; confirm right before typing sensitive data, not earlier.

## Documentation delivery

The first `createBrowserTab` result contains the whole API reference and policy as extra text items before the tab state ("first-use documentation is still displayed", and `getBrowser()` shows it once). The same text appears to be the tool's own documentation, not a user installed skill. Hypothesis: this keeps the model's base prompt small and loads the manual only when a browser is used.

## Gaps in this evidence

- Single session, one site, no failure paths shown (stale index, blocked origin, popup, dialog, login).
- Cursor and concurrent click behavior come from the owner's observation; the mechanism is unknown.
- AX tree internals (how indices are assigned, how diffs are computed, whether roles come from the browser accessibility tree or DOM) are inferred from output only.
- Token counts were not measured; sizes above are character counts of the pasted output.
