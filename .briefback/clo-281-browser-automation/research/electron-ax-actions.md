# Electron accessibility snapshots and element actions

Snapshot: 2026-12-04. Scope: can Electron's `WebContentsView`, through CDP on `webContents.debugger`, give Clowdy Codex-style observation (numbered accessibility text, diffs) and element-targeted actions, and at what cost. Target behavior: `codex-reference.md`.

Measured with the repo's Electron 45.2.1 (Chromium 156.0.8078.75) on macOS, hidden `show: false` windows, a throwaway fixture page, and four public pages (read-only). The work stopped early: a probe fixture server raised an uncaught error and Electron showed a native error dialog (see Assumptions and limits). Items 4 to 7 were therefore NOT run; they are marked "unverified" and contain only inference from CDP documentation and the existing code.

## Summary

- Verdict: observation is feasible and cheap. `Accessibility.getFullAXTree` gives roles, names, values, states, link URLs and focus in 1 to 10 ms on small pages and about 100 to 170 ms on 3,700 to 5,500 node pages. A Codex-like numbered tree, stable indices and a `~` / `+` / removed-range diff worked on a fixture in a prototype of about 250 lines.
- Pick: AX tree as the source, with `backendDOMNodeId` as the identity of a ref. Use `DOMSnapshot.captureSnapshot` only as a second call for geometry (viewport filtering) and clickable hints. Frames need stitching: the main call does not descend into iframes.
- Token cost is the main risk. On a long page a full numbered tree is 2 to 3 times larger than `innerText` (Wikipedia article: 15,948 tokens against 5,103). A viewport-first default (about 0.4k to 1.7k tokens on the same pages) plus folding inline links into paragraph lines (7,053 tokens full) makes it competitive. Per-step diffs are small (a menu click: 170 characters, about 43 tokens).
- Stale refs are detectable: after a reload the old `backendNodeId` failed with `Node with given id does not belong to the document`, and new ids did not reuse old numbers in that probe. Keep a per-tab navigation generation anyway.
- Acting by ref, background (hidden window) operation, screenshot formats and Playwright relay are unverified. Section 4 to 7 give a design by inference and the checks still needed.

## Stage 4 candidate measurements (2026-12-05)

At `ef673f69c` with the uncommitted Stage 4 snapshot, agent, test and fixture changes, Electron 45.2.1 on macOS used an isolated profile and an inactive opacity-zero offscreen window at 1280×800. The fixture server bound to loopback. One read per public page; output includes the header and footer and tokens are not measured. The fixture differs from the research fixture, so its cost is not comparable. Public content and loading may vary.

| Page | body.innerText characters | Viewport observation characters | Lines |
| --- | ---: | ---: | ---: |
| Stage 4 fixture | 22 | 254 | 9 |
| example.com | 917 | 1,151 | 9 |
| reforma.ai | 3,869 | 839 | 17 |
| Python json docs | 27,461 | 6,687 | 204 |
| Wikipedia Web browser | 20,413 | 5,743 | 141 |

The default output exceeds the earlier fold-and-viewport figures on example.com, Python docs and Wikipedia; the cost criterion remains open. These are one-run measurements, not a controlled performance benchmark.

The final follow-up run after review fixes at the same revision with further uncommitted Stage 4 changes used the same isolated Electron setup and the fixture's frame scroll, node removal, clone and reload checks. The observation size includes header and footer; `fresh body` is a fresh snapshot with those two lines omitted, to compare with the earlier research tree. The other size keeps refs issued during previous navigations in the same tab. One read per page; content and timing can change.

| Page | innerText characters | Existing tab, total | Fresh tab, total | Fresh body |
| --- | ---: | ---: | ---: | ---: |
| Fixture | 22 | 255 | not measured | not measured |
| example.com | 917 | 1,151 | 1,144 | 1,021 |
| reforma.ai | 3,869 | 808 | 799 | 632 |
| Python json docs | 27,461 | 5,344 | 5,275 | 5,077 |
| Wikipedia Web browser | 20,413 | 3,938 | 3,724 | 3,568 |

After removing repeated image descriptions from named controls, the fresh body exceeds the earlier fold-and-viewport figures on example.com and reforma.ai, while Wikipedia is below its earlier figure. The cost criterion remains open; header/footer and changing page contents limit direct comparisons. Frame scroll was checked for both same-origin and out-of-process fixture frames. Windows, nested frames and ref actions remain unverified.

### URL fidelity follow-up

On `ef673f69c` with the reviewed Stage 4 changes, the isolated Electron fixture and public-page run exited 0. Fresh viewport bodies measured 1,019 characters on example.com, 616 on reforma.ai, 5,041 on the Python docs and 4,319 on Wikipedia. The Wikipedia page had 99 lines in this run, versus 70 in the preceding sample. The output keeps external schemes and hosts and redacts URL credentials; the earlier prototype shortened origins. These single live-page readings do not establish a controlled performance comparison. Stage 11 records real token use on a stable workload.

## Findings

### 1. Snapshot source (measured)

Fixture: nav with toggle, form, switch, accordion, same-origin iframe (`srcdoc`), cross-origin iframe (`localhost` against a `127.0.0.1` page, so out of process), open shadow DOM component, hidden elements. Fixture AX tree: 142 nodes, 61 KB of JSON.

| Source | Measured | Strengths | Weaknesses |
| --- | --- | --- | --- |
| `Accessibility.getFullAXTree` | 142 nodes, 3 to 9 ms; 5,242 nodes on Wikipedia in about 120 to 170 ms | Roles, computed names, `value` (email field `a@b.c`, select `United States`), properties `checked`, `expanded`, `disabled`, `selected`, `focusable`, `focused`, `required`, `readonly`, `multiline`, link `url`, heading `level`. `backendDOMNodeId` on every node. Open shadow DOM content is inside the tree (`Shadow input`, `Shadow button`). `display:none`, `hidden` and `aria-hidden` text are absent. Off-screen text (`left:-9999px`) and far-below content are present | Main frame only: `Iframe` nodes have no children. No geometry. `none`/`generic` noise |
| `getFullAXTree {frameId}` | Same-origin iframe: 8 nodes, about 1 ms | Works with the `frameId` from `DOM.describeNode` of the iframe element | Fails for an out-of-process frame |
| OOPIF via `Target.getTargets` + `Target.attachToTarget {flatten: true}` then `getFullAXTree` with `sessionId` | 11 nodes, about 2 ms | `webContents.debugger.sendCommand(method, params, sessionId)` accepts the session. Cross-origin button and input appeared with names | `attachToTarget` failed with `No target with given id found` until `Target.getTargets` was called first. `backendDOMNodeId` values collide between sessions, so a ref key must include the session. `Page.getFrameTree` lists only same-process frames; the OOPIF is found through `DOM.describeNode(...).frameId`, which equals its `targetId` |
| `DOMSnapshot.captureSnapshot` | 2 ms on the fixture, 19.8 KB JSON | One call returns all DOM nodes with `backendNodeId`, layout `bounds`, `isClickable` (31 nodes, including the role-less `div` with an onclick and the canvas that AX shows as plain text or `Canvas`), `inputValue`, `inputChecked`, `optionSelected`, `shadowRootType`, same-process iframe documents | No accessible names or roles. Does not include out-of-process iframes. Includes `display:none` DOM with no layout entry. `bounds` are device pixels, not CSS pixels: on a 2x display a link at CSS x 435 showed 871. Divide by `devicePixelRatio` |
| `DOM.getDocument {depth: -1, pierce: true}` | 1.8 ms, 32 KB | Useful to resolve nodes | No semantics |
| `Accessibility.getPartialAXTree` | 0.4 ms for one node | Cheap single-node check (name, state of one ref) | Not run beyond one call |
| `Accessibility.queryAXTree` | Timed out (5 s) in all four variants tried (root `backendNodeId` + role, `nodeId` + role + name, `body` + name, and after `Accessibility.enable`) | Would give role/name lookup in the browser | Unusable in this probe. Cause unknown (hidden window? Chromium 156?). Do not depend on it |

Decision: AX tree for the text and identity, `DOMSnapshot` for geometry and clickable hints, `DOM.describeNode` for frame stitching. Reasons: names and roles come from Chromium's own computation (the Codex tree is also accessibility-derived), states are native, and the cost is a few milliseconds for typical pages.

`Accessibility.enable` side effects: `getFullAXTree` worked without it (first call 9 ms, second 3 ms; with enable 3 ms). Not measured: whether Chromium keeps the AX tree alive after the first call (so every page mutation pays for AX updates), and its cost on heavy pages. This matters because the app's own tab is a long-lived view. Treat as unverified; test on a heavy page by timing a DOM mutation loop with and without a previous AX call.

### 2. Codex-like text tree and measured size (measured)

Prototype line shape (indented by emitted ancestors, containers flattened): `<idx> <role> (<states>) "<name>" Value: "<value>" | <href>`. Examples from the dumps: `3 button (collapsed) "Menu"`, `19 combobox (collapsed) "Country" Value: "United States"`, `9 link "inline link" Value: /inline`, `23 checkbox (unchecked) "I agree"`, `33 switch (unchecked) "Annual billing"`, `6 heading (h1) "Fixture page"`. Link URLs are shortened: same origin shows path only, other origins drop scheme and `www.`.

Rules that reduced size: drop `InlineTextBox`, `LineBreak`, `ListMarker`, ignored nodes; flatten `generic`, `none` and landmark containers unless named; under a named button, link, heading, checkbox, option or textbox drop child static text (it repeats the name); drop unnamed images.

"Fold" = paragraph and list items that contain only text and links become one `text` line with `[idx link text]` markers, so inline links keep refs but not their own lines. Sizes (characters, tokens as chars/4, lines). `innerText` is `document.body.innerText`, what `inspect` returns today.

| Page | innerText | Full, containers kept | Default (flattened) | Fold | Viewport | Fold + viewport | Interactive only | Interactive + headings | Collapse text to 120 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Fixture (1280x800) | 415 ch, 31 ln, 104 tok | 1,807 ch, 71 ln, 452 tok | 1,345 ch, 47 ln, 336 tok | 1,314 ch, 45 ln, 329 tok | 1,087 ch, 37 ln, 272 tok | 1,056 ch, 35 ln, 264 tok | 917 ch, 31 ln, 229 tok | 1,130 ch, 39 ln, 283 tok | 1,345 ch, 47 ln, 336 tok |
| example.com | 917 ch, 13 ln, 229 tok | 1,063 ch, 13 ln, 266 tok | 1,014 ch, 7 ln, 254 tok | 1,013 ch, 7 ln, 253 tok | 1,014 ch, 7 ln, 254 tok | 1,013 ch, 7 ln, 253 tok | 57 ch, 1 ln, 14 tok | 57 ch, 1 ln, 14 tok | 187 ch, 2 ln, 47 tok |
| reforma.ai (read-only) | 3,869 ch, 214 ln, 967 tok | 12,093 ch, 339 ln, 3,023 tok | 8,571 ch, 206 ln, 2,143 tok | 8,419 ch, 193 ln, 2,105 tok | 607 ch, 15 ln, 152 tok | 585 ch, 13 ln, 146 tok | 3,048 ch, 71 ln, 762 tok | 3,848 ch, 92 ln, 962 tok | 8,178 ch, 175 ln, 2,045 tok |
| Python docs `json` page | 27,461 ch, 814 ln, 6,865 tok | 90,819 ch, 2,849 ln, 22,705 tok | 68,863 ch, 2,461 ln, 17,216 tok | 50,150 ch, 1,495 ln, 12,538 tok | 6,959 ch, 222 ln, 1,740 tok | 5,605 ch, 199 ln, 1,401 tok | 13,357 ch, 250 ln, 3,339 tok | 14,044 ch, 266 ln, 3,511 tok | 51,639 ch, 1,567 ln, 12,910 tok |
| Wikipedia "Web browser" | 20,413 ch, 220 ln, 5,103 tok | 96,012 ch, 2,337 ln, 24,003 tok | 63,793 ch, 1,327 ln, 15,948 tok | 28,211 ch, 320 ln, 7,053 tok | 6,307 ch, 159 ln, 1,577 tok | 3,585 ch, 70 ln, 896 tok | 36,574 ch, 509 ln, 9,144 tok | 36,973 ch, 521 ln, 9,243 tok | 58,735 ch, 1,267 ln... see note |

Note on the last cell: Wikipedia collapse-to-120 was 58,735 ch, 1,055 ln, 14,684 tok. The Python docs fold was measured; its Wikipedia and docs `viewport` rows are the first-screen at 1280x800 CSS pixels after the device pixel fix. Timing: tree build 1 to 25 ms on small pages, 98 to 170 ms on the two long pages (includes the layout call when the viewport filter is on).

Reading the numbers:

- The default tree costs more than `innerText` on every page with links: x2.2 (reforma.ai), x2.5 (docs), x3.1 (Wikipedia). It carries structure the model needs (refs, states), but a full dump on a long page is expensive. Codex's own landing-page example is 268 nodes and about 30 KB (7.5k tokens), so a full first tree of that size is within what the reference accepts.
- The strongest levers are the viewport filter (-90 to -93% on Wikipedia and reforma.ai) and the paragraph fold (-56% on Wikipedia, -27% on docs). Interactive-only is a useful second mode for "what can I click" (762 tokens on reforma.ai). Text truncation to 120 characters saved only 5% to 25% and is the weakest lever.
- Do not combine fold with interactive-only: folded links disappear from the interactive list (Wikipedia gave only 65 lines). Interactive-only must not fold.
- Prototype defects seen in dumps: `<br>`-separated text joins without a space (`changes.Fine-tune`); role-less clickable `div` appears as plain text (needs the `isClickable` hint from `DOMSnapshot`); an unnamed `Canvas` has no hint; `example.com` has no heading line because the page's heading is not an accessible heading in the measured version (not investigated).
- Viewport filter must also report what was cut, for example a final line `Showing the visible part of the page (62 of 1,327 lines). Scroll or request the full page`. Not prototyped.

### 3. Stable refs, diff and stale detection (measured on the fixture)

Index: a per-tab map from `<session or main>:<backendDOMNodeId>` to a small integer, assigned on first emission and never reused. Indices are not dense (skipped numbers are nodes that were seen but not emitted, or dropped).

Measured behavior (inline fold off unless noted):

- Menu toggle open: the whole diff was 170 characters (about 43 tokens):
  ```
  ~ 3 button (expanded) "Menu"
  + 48 navigation "Mobile navigation"
  +	 49 link "Pricing" Value: /#pricing
  +	 50 link "FAQ" Value: /#faq
  +	 51 link "Contact" Value: /#contact
  ```
  The `display:none` nav kept its DOM node, but its AX nodes appeared only when shown, so its first appearance got new indices 48 to 51, as in the Codex log (new nodes at the end).
- Menu toggle closed: `~ 3 button (collapsed) "Menu"` and `- removed 48-51`.
- Open again: the same links got the same indices (FAQ was 50 before and after). Rule: a node keeps its index for as long as its DOM node object lives, including through hide and show.
- Remove and reinsert the same element (`el.remove()` then `insertBefore(el)`): diff `- removed 31` then `+ 31 button "Covered button"`, same index. A clone gets a new index (54).
- Switch click (`billing`): `~ 23 switch (checked) ...`, and the price text, whose text node was replaced by `textContent=`, produced `+ 52 text "Pro: $20 per month, billed annually"` and `- removed 24`. The text identity follows the text node. With paragraph fold on, the paragraph keeps the paragraph's backend id; that run was cut off (see Assumptions), so the stability gain is expected but unverified.
- Accordion: `~ 26 button (expanded) ...` plus `+ 53 text "It is a fixture page."`.
- Diff size after a typical click: 1 to 5 lines. A changed line is detected by comparing the rendered text of an index (name, states, value).
- Missing in the prototype: an anchor for added lines. Flattened containers made depth useless for a "(in N)" hint, so the format below uses `(after N)`, the index of the previous line in the new tree. Not run.
- Focus: the AX `focused` property appears as `(focused)` in the line; a footer line with the focused ref is straightforward but was not run.

Stale refs (measured): after `location.reload()` the old Menu `backendNodeId` 13 gave `DOM.resolveNode` error `Node with given id does not belong to the document`; in the new document the same button had backend id 175 and the first ids were 173 to 175, so numbers were not reused in that run. Chromium does not promise this, so refs carry a generation: increment on every main-frame navigation (`did-start-navigation` for a different document, not same-document `pushState`) and on `render-process-gone`; a ref from an older generation is stale without any CDP call. For same-generation removal: `DOM.resolveNode` fails or `Runtime.callFunctionOn(this.isConnected)` returns false (the latter not run; do not rely on `resolveNode` alone, a detached node kept alive by script may still resolve).

The observation baseline: the Codex docs say a screenshot resets the diff baseline. We do not need that: screenshots are out of band and do not touch the stored previous tree. Keep the previous tree per tab and reset it on navigation, on a `full: true` request, and when an action reports `stale`.

### 4. Acting by ref (UNVERIFIED, not run)

Nothing here was probed. The design uses documented CDP methods and the code already in `#dispatchInput`.

- Resolve: `DOM.resolveNode({backendNodeId})` in the right session gives an object id, then `Runtime.callFunctionOn` with `isConnected`, `disabled`, `getBoundingClientRect` in one call returns a state packet.
- Scroll: `DOM.scrollIntoViewIfNeeded({backendNodeId})`. Then `DOM.getContentQuads` or `DOM.getBoxModel` gives the centre. Quads are in the node's frame viewport coordinates; for an iframe they must be offset by the frame owner's position, and for an OOPIF the click must go through that session's `Input` domain, or be computed through the parent. Unverified.
- Occlusion: `DOM.getNodeForLocation({x, y, includeUserAgentShadowDOM: false})` returns the hit node; compare with the target and its descendants (compare backend ids; shadow hosts and labels are the common false positives). Only the fixture's covered button was meant to test this.
- Click: `Input.dispatchMouseEvent` pressed and released, as in the current code. The current takeover logic relies on Electron's `before-input-event` firing during `sendCommand`; element actions that use `callFunctionOn` (focus, `setValue`) do not generate those events, so they need their own guard against concurrent user input.
- Text: focus the element (`DOM.focus` or `callFunctionOn` `el.focus()`), select content if replacing, then `Input.insertText` (the current `type` uses `webContents.insertText`). Frameworks that listen to `beforeinput` or `input` events normally receive them. React-controlled inputs set through `value=` need a native setter plus an `input` event; prefer `insertText`.
- Checkbox, radio, switch: a click at the centre. Native checkbox may have a tiny box with the text in a label; the AX node centre is the control. Custom switches built on `role=switch` buttons work by click.
- `<select>`: a click opens a native popup that CDP mouse events do not drive well; use `callFunctionOn` to set `selectedIndex` and dispatch `input` and `change`, with the option chosen by AX name or value. The fixture logs `country:<value>` to verify. Unverified.
- Keys with a focused element: focus first, then the existing key path.
- File upload: `DOM.setFileInputFiles({files, backendNodeId})`. Needs a daemon-to-desktop path rule (the file must exist on the machine running Electron); remote runs need a separate decision. Unverified.
- Fallbacks needed: canvas and custom drawn widgets (coordinate click from a screenshot), role-less clickable `div` (hint from `DOMSnapshot.isClickable`), iframes and OOPIFs (frame offset or session), native pickers and dialogs (outside CDP).
- Click failure reports (proposed, exact strings in the last section): stale, covered by another element, off-screen after scroll, disabled, not visible (zero size), not found in the frame.

### 5. Visibility and background work (PARTLY MEASURED, mostly unverified)

Measured, in `show: false` windows with an attached view (focus never stolen):

- `Accessibility.getFullAXTree`, `DOMSnapshot.captureSnapshot`, `Page.getLayoutMetrics`, `DOM.*` and `Runtime.evaluate` all worked in a hidden window. This is the supporting evidence that observation does not need a visible tab.
- `queryAXTree` timed out in the hidden window (item 1); it may be a hidden-window effect or not. Unknown.
- Not measured: `Input.dispatchMouseEvent` and key events hidden; `Page.captureScreenshot` and `capturePage` hidden, covered and detached; rAF throttling; `IntersectionObserver`. The fixture contains an rAF counter and a lazy `IntersectionObserver` target for this, but the check did not run.
- Navigation is unresolved. A second `loadURL` on a hidden window appeared to hang or return `ERR_FAILED (-2)` in several runs, and the same `loadURL` on external pages failed for a second view in one process (reforma.ai after Wikipedia, docs.python.org after example.com). The local-server cases were caused by a probe bug (item "Assumptions"), so they prove nothing. The external-page failures were not explained and not repeated in isolation after the fix; each of those pages loaded fine as the first and only load of a process. Treat "navigation in a hidden window" as unverified and test it before dropping the visibility rule.

Inference from the current code: `controlAction` already notes that macOS can report `visibilityState !== 'visible'` for an occluded or hidden view and that `capturePage` then fails with `Current display surface not available for capture`. Pure CDP reads and DOM-level actions avoid that dependency; pixel-dependent steps (screenshots, real mouse events, occlusion by native layers) do not. A plausible rule is: observation and ref actions that use DOM-level or CDP input may run when the view is attached but not visible, screenshots require a visible surface (or `Page.captureScreenshot`, unverified when hidden), and background throttling effects (timers, rAF, lazy loading) are reported as a warning. This needs the unrun probes.

### 6. Screenshots (UNVERIFIED, not run)

No JPEG or PNG measurement was made. Facts from the code: the current path uses `contents.capturePage()`, encodes PNG, caps at 3 MiB and 8000 px per side, and retries on `UnknownVizError` while the surface is unavailable. Planned comparison (not done): `Page.captureScreenshot {format: 'jpeg', quality: 60..80}` against PNG for a 1280x800 viewport, `clip` for an element region, `captureBeyondViewport` for full-page, and time for each. Expected from general experience, not measured: JPEG is several times smaller than PNG for photos and gradients; text-heavy pages compress less. Per Codex, the model gets text and the image goes in metadata for the UI; the same split needs a daemon-side thumbnail channel (see `direct-control.md` on attribution).

### 7. Locators: `playwright-core` against our own lookup (reasoned, no prototype)

Not prototyped. Reasoning:

- `playwright-core` `connectOverCDP` needs a WebSocket URL. `webContents.debugger` is an in-process API, so a relay would be a local WebSocket server that forwards `message` events and `sendCommand`. It also needs a browser-level target model (`Target.*` events, `Browser.*`), which an Electron `webContents` debugger does not expose in full. Electron's `--remote-debugging-port` would expose every page in the app, including the user's own session, contradicting the lease isolation in `direct-control.md`.
- Added cost: a large dependency to ship and license-check (`./clowdy licenses`), a relay to secure, and Playwright's own actionability waits running through a path that cannot see our takeover guard. Gains: `getByRole`, `getByText`, auto-waiting, `fill`, `selectOption`.
- Own lookup: the snapshot already has role, name, value and state per node, so `find({role, name, text})` over the stored tree is a short function, returns refs, and keeps all input behind `#dispatchInput` and the lease check. It lacks auto-waiting, which we can offer as a bounded `wait_for` that polls the snapshot.
- Recommendation (low confidence, because no prototype ran): do not add `playwright-core`. Implement index refs plus a role/name/text lookup over our snapshot. Revisit only if a CDP relay with browser-level targets turns out to be small.

## Relevant files

- `apps/desktop/src/main/browser.ts` (`controlAction` at about line 548, `#dispatchInput` at 490, `controlVisible` at 534, screenshot loop near 750): the single place that would host snapshot and ref actions; it already attaches `webContents.debugger` per input and detaches after.
- `apps/desktop/src/main/browserControl.ts`: lease and daemon channel carrying `NativeBrowserAction`.
- `apps/daemon/src/runs/browser-tools.ts`, `apps/daemon/src/browser/broker.ts`: the eight tools and the broker; `inspect` and `click(x,y)` would change.
- `apps/desktop/scripts/check-browser-agent-main.cjs`, `apps/daemon/test/browser-electron.test.ts`: existing isolated Electron checks; those use a shown window, which the probes here avoided.
- Probe dumps, temporary and removed after this task: `/tmp/ax-probe/dump-*.txt`. The prototype (about 250 lines, `ax.cjs`) is not committed; its algorithm is described in items 2 and 3.

## Constraints

- A debugger attach is exclusive: the existing code throws `Browser input is unavailable while DevTools is attached`. A long-lived AX session would need the same rule.
- Refs must be tab-scoped and lease-scoped; an agent must never name a `webContents` id.
- Remote sessions: `localhost` and file paths for upload refer to the desktop host. Unchanged from `direct-control.md`.
- `backendDOMNodeId` collides between CDP sessions; key by session. Out-of-process frames need `Target.getTargets` before `attachToTarget`.
- `DOMSnapshot` bounds are device pixels; divide by `devicePixelRatio`.
- UI text rules in the root `AGENTS.md` (no trailing period for single-sentence messages) apply to error strings that the app shows; model-facing tool errors below end with a period only when they have two sentences, to stay consistent.

## Sources

- Electron `webContents.debugger` and `WebContentsView` documentation (general reference, consulted from knowledge, not re-fetched; date of check: 2026-12-04).
- Chrome DevTools Protocol: `Accessibility`, `DOMSnapshot`, `DOM`, `Input`, `Page`, `Target` domains (general reference from knowledge, not re-fetched).
- `codex-reference.md` (owner logs, 2026-12-04).
- Our own probe runs on 2026-12-04 against Electron 45.2.1 (Chromium 156.0.8078.75), a local fixture, `https://example.com/`, `https://reforma.ai`, `https://docs.python.org/3/library/json.html` and `https://en.wikipedia.org/wiki/Web_browser`.

## Open questions

- Hidden-window navigation: why `loadURL` hung or failed with `ERR_FAILED (-2)` on external pages loaded second in a process; reproduce in isolation with a safe fixture server.
- Does the first `getFullAXTree` leave Chromium's AX mode on for the tab, and what does it cost in steady state?
- Can `queryAXTree` ever work here? If not, drop it from any design.
- Acting by ref: all of item 4, in particular iframe and OOPIF coordinates, `<select>`, file upload, occlusion false positives.
- Screenshots hidden, covered and detached, and JPEG against PNG numbers.
- Whether to show `isClickable` role-less elements as `clickable` lines (small cost, large value for custom widgets).
- Viewport default against full default: owner decision (see recommended shapes).

## Assumptions and limits

- Probe incident: the fixture server in the probe mapped only the path `/` to a file. A URL such as `/?x=1` resolved to the fixture directory and `readFileSync` raised `EISDIR` as an uncaught exception, which made Electron show a native "A JavaScript error occurred in the main process" dialog on the user's screen. This breached the "no screen-visible tests" request. The cause was the probe's own server, not Electron. As a result: every "second `loadURL` hangs or fails" observation on the local server was this bug and is void; the probes after that point were stopped and the work in items 4 to 7 was not run.
- The measured numbers come from one macOS display with `devicePixelRatio` 2, a 1280x800 viewport, and a single run per page (no repetition, no variance). Token counts are characters divided by 4, not a tokenizer.
- The public pages were loaded once, read-only; their content changes over time.
- The prototype tree is a research prototype, not a spec: role names are Chromium's AX role names (`textbox`, `combobox`, `switch`), not Codex's wording.
- Stale-after-navigation was measured for `location.reload()` only; not for `loadURL` to another document, bfcache restores, or cross-site process swaps.
- Everything in items 4, 5 (beyond reads), 6 and 7 is inference.

## Recommended shapes

These are proposals for a developer to implement; shapes derive from the measured prototype.

Header and footer per observation:

```
Browser tab: 1, Title: "Fixture", URL: "http://127.0.0.1:8080/"
<lines>
The focused element is 14 textbox "Name"
```

Line (tab indent = nesting of emitted ancestors, containers flattened, OOPIF and same-origin iframe content nested under the `iframe` line):

```
<ref> <role>[ (<state>, ...)][ "<name>"][ Value: "<value>"][ Value: <url>]
```

- Ref: a positive integer, per tab, assigned from `session:backendDOMNodeId` on first emission, never reused while the tab lives; a navigation or process loss starts a new generation and the numbering may restart.
- States, in this order when present: `h1`..`h6`, `checked`/`unchecked`/`mixed`, `expanded`/`collapsed`, `selected`, `pressed`, `disabled`, `required`, `readonly`, `invalid`, `focused`.
- Links: `Value:` is the destination, path only for the page's own origin.
- Paragraphs and list items that hold only text and links: one `text` line with `[<ref> <link text>]` markers; not in interactive mode.
- Default view: visible part of the page only, with a closing line `Showing 62 of 1327 lines, scroll or ask for the full page`; modes `full`, `interactive`.
- Role-less clickable elements: `<ref> clickable "<text>"` (from `DOMSnapshot.isClickable`, needs a fixture check).

Diff (after any action, against the previous tree of the tab; the first call or a `full` request returns the whole tree):

```
~ <full new line>                      changed (same ref)
+ <full line>  (after <ref>)           added subtree root; its descendants follow, tab-indented, prefixed with +
- removed <a>-<b>, <c>                 refs no longer in the tree
```

An empty diff returns `No changes`. Measured example, menu open: `~ 3 button (expanded) "Menu"` and a four-line `+` subtree, 170 characters.

Error messages (model-facing, one sentence each, no stack traces):

- Stale after navigation or removal: `Ref 12 is stale: the page changed. Read the page again.`
- Never issued: `Ref 12 does not exist. Read the page again.`
- Covered: `Ref 12 is covered by 31 button "Cookie banner". Close or scroll it away first.` (name the blocking ref when it is in the tree, otherwise its tag).
- Off-screen after scrolling into view: `Ref 12 is outside the visible area and could not be scrolled into view.`
- Disabled: `Ref 12 is disabled.`
- Zero size or hidden: `Ref 12 is not visible.`
- Tab not visible, only when a visible surface is needed (screenshots, real pointer input): `The browser tab is not visible. Ask the user to bring it back.` (replaces the current `Browser tab is not visible` message only if background work is verified, see item 5).
- Lost control: unchanged `Browser control was revoked`.
