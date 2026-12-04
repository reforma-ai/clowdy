# Landscape of agent-browser tools

Snapshot: 2026-12-04. Method: vendor docs and repositories fetched through a page-to-text tool (so tables and quotes are summaries of the page, not byte-exact), plus web search. Nothing was run. Claims are marked [vendor] (the seller says so), [community] (third-party post or benchmark), [spec] (standards document), [unverified] (could not confirm from a primary source).

## Summary

- The three strongest vendor surfaces now agree on the observation: an accessibility tree as text, one numbered or tagged ref per element, act by ref, screenshot only when layout matters. Playwright MCP (`[ref=e5]`), Chrome DevTools MCP (`uid`), Anthropic's browser toolset (`[ref_2]`), agent-browser (`@e2`) and Codex (`<index> role name`) all do this.
- Anthropic's own `browser_toolset_20260801` is a discrete-tool surface (31 members), refs plus coordinate fallback, `read_page`/`find`/`get_page_text` for observation, and batching through several tool calls in one turn. It is the best published template for a multi-vendor MCP surface, and it is for Claude. [vendor]
- OpenAI's computer-use guide recommends code execution (Playwright or PyAutoGUI through a function tool) for its newest model, which corroborates the REPL shape seen in the Codex log. It also has a batched `actions` array. The public Codex browser docs say nothing about the REPL, the AX index or diffs. [vendor]
- "Models are trained to work like Codex" is not supported by anything public. No vendor states that its model was trained on a particular tool shape for browsers. Anthropic says only that it trained for prompt-injection resistance. Treat the belief as unverified. What is observable: all frontier models handle ref-based tree tools well, and the docs of all three vendors steer to the tree first.
- Token evidence is thin and mostly [community]. The solid mechanisms: tree text instead of screenshots, scoped reads (`interactive` filter, subtree by ref), diffs after actions, and not returning an observation after every call. Playwright MCP's own docs rate snapshots "Low" and screenshots "High" in token cost.
- Human-in-the-loop is where products differ most, and public detail is poor. Codex Cloud has explicit Take over / Return control; the Codex log has agent-initiated `requestUserTakeover`. Claude in Chrome documents per-action and per-site approvals but not takeover. Atlas has Watch Mode and logged-out mode.

## Findings

### 1. Playwright MCP (Microsoft) [vendor]

- Tool count is large: 72 tools in the README, grouped by capability. Core (24): `browser_click(element?, target, doubleClick?, button?, modifiers?)`, `browser_close`, `browser_console_messages(level, all?, filename?)`, `browser_drag`, `browser_drop`, `browser_emulate_media`, `browser_evaluate(element?, target?, function, filename?)`, `browser_file_upload(paths?)`, `browser_fill_form(fields)`, `browser_find(text?, regex?, maxResults?, filename?)`, `browser_handle_dialog(accept, promptText?)`, `browser_hover`, `browser_navigate(url)`, `browser_navigate_back`, `browser_network_request(s)`, `browser_press_key(key)`, `browser_resize`, `browser_run_code_unsafe(code?, filename?)`, `browser_select_option`, `browser_snapshot(target?, filename?, depth?, boxes?)`, `browser_take_screenshot(element?, target?, type?, filename?, fullPage?, scale)`, `browser_type(element?, target, text, submit?, slowly?)`, `browser_wait_for(time?, text?, textGone?)`. Plus `browser_tabs(action, index?, url?, isolatedContext?)`. Opt-in groups via `--caps`: network, storage (17 tools), devtools (13), pdf, testing, config, and `vision`.
- Observation: `browser_snapshot` returns the accessibility tree as YAML-like text with `[ref=eN]`, for example `textbox "What needs to be done?" [ref=e5]`, `checkbox "Toggle Todo" [ref=e10]`. Tools take `target: "e10"`. Most tools return a fresh snapshot after each action; refs stay valid until the page changes. `depth` and `target` (subtree) scope it; `boxes` adds `[box=x,y,w,h]` (off by default).
- Coordinate tools (`browser_mouse_click_xy`, `move_xy`, `drag_xy`, `down`, `up`, `wheel`) exist only behind `--caps=vision`. Default is ref-based, so "vision" is a capability flag, not the default.
- Defaults: `--snapshot-mode` accepts `full` (default) or `none`; `--image-responses` accepts `allow` (default), `omit`, `only`. Screenshots are saved to the output directory by default, with the file path in the result.
- Incremental snapshots: release notes of v0.0.43 introduced diffs (unchanged subtrees collapsed as `- ref=<id> [unchanged]`) and v0.0.51 notes say `--snapshot=incremental` is the default [community mirror of release notes, not read on GitHub]. The current README lists only `full` and `none`, and the current snapshot docs do not mention diffs. Current status: [unverified], possibly removed or renamed.
- Token discussion: the README says the CLI form is "more token-efficient" because it avoids large tool schemas and verbose trees in context; MCP is for persistent, introspective loops. `browser_find` is described as cheaper than a full snapshot when only one ref is needed. [vendor]
- Community numbers: a Feb 2026 Playwright-team demo showed about 114k tokens (MCP) versus 26.8k (CLI) for one task; a Checkly re-run found "more or less the same" consumption, and another re-run on later versions came out about even (about 3.6k each). The 5k to 15k tokens per interaction figure is a blog claim, not a controlled benchmark. [community, conflicting] A tool-definition cost is also cited (25 tools, about 17.9k characters) [community].
- Safety flags: `--allowed-origins`, `--blocked-origins` (the docs state origin lists are not a security boundary in the strict sense; `--secrets` is "a convenience and not a security feature"). `--extension` attaches to a running Chrome or Edge through an extension.

### 2. Chrome DevTools MCP (Google) [vendor]

- 63 tools in 13 categories (many gated). Input: `click(uid, dblClick?, includeSnapshot?)`, `fill(uid, value, includeSnapshot?)`, `fill_form(elements, includeSnapshot?)`, `hover`, `drag`, `press_key(key, includeSnapshot?)`, `type_text(text, submitKey?)`, `upload_file(filePaths, uid)`, `handle_dialog`, `click_at(x, y)` only with `--experimentalVision=true`. Observation: `take_snapshot(filePath?, selector?, verbose?)` returns an accessibility-tree text where each element has a `uid`; the docs say to "always use the latest snapshot" and to prefer it over screenshots; `take_screenshot(filePath?, format?, fullPage?, quality?, uid?)`.
- Distinctive: `includeSnapshot` is opt-in per action, default false, so an action returns a short acknowledgment and the model decides whether to pay for an observation. Observation cost is therefore explicit and per call.
- `evaluate_script`, `list_console_messages`, `list_network_requests`, performance traces, Lighthouse, heap snapshots, and `--slim` mode (reduced set for basic tasks). Experimental `list_webmcp_tools` and `execute_webmcp_tool` behind `--categoryExperimentalWebmcp=true`.
- Connection: it launches or connects to Google Chrome (or Chrome for Testing) over CDP; the README points to separate guides for `--browserUrl`, user data dir and connecting to a running Chrome (not read). Usage statistics are on by default (`--no-usage-statistics` to opt out).
- The snapshot line format is not shown in the README; it is [unverified] here.

### 3. Anthropic [vendor]

- Computer use tool (`computer_toolset_20260801`, 17 members): `screenshot`, `zoom(region)`, click variants with `coordinate`, `left_click_drag`, `mouse_move`, `scroll`, `type`, `key`, `hold_key`, `wait`. Coordinates are in the pixel space of the screenshot you return; the API does not downscale (an oversized image is a validation error), so the executor resizes and maps clicks back. Limits: newer models 2,576 px long edge and 4,784 visual tokens; earlier ones 1,568 px and about 1.15 MP. Visual tokens are `ceil(w/28) x ceil(h/28)`; about 1,000 to 1,800 input tokens per screenshot. Recommended web size 1280x800 or 1366x768; avoid above 1920x1080.
- Browser use tool (`browser_toolset_20260801`, stable, client side, 27 members on by default, 31 with optional): `navigate(url|back|forward|reload)`, `screenshot`, `zoom`, `left_click/right_click/middle_click/double_click/triple_click/hover(target, modifiers?)`, `left_click_drag`, `mouse_move`, `scroll(target, scroll_direction, scroll_amount?)`, `scroll_to(ref)`, `type(text)`, `key(text, repeat?)`, `hold_key`, `wait`, `read_page(filter?, depth?, ref?)`, `find(query)` (up to 20 matches), `get_page_text`, `form_input(ref, value)`, and tab tools. Off by default: `file_upload`, `javascript_exec`, `read_console`, `read_network`.
- Targets: a `target` is `{"type":"ref","ref":"ref_2"}` or `{"type":"coordinate","x":..,"y":..}`. Tree line format: `link "Getting started" [ref_2]`, `textbox "Search docs" [ref_3]`. `read_page` output is capped at 50,000 characters, with a depth cap (default 15). The executor owns ref assignment; refs live until navigation or a material DOM change; a stale ref must return an error telling the model to re-read.
- Guidance quoted in substance: prefer refs where an accessibility tree is usable; fall back to coordinates for canvas, video, virtualized lists, cross-origin iframes; "read the tree before you screenshot"; a tree read of a typical page "often costs fewer input tokens than a screenshot".
- Batching: several tool calls in one assistant turn are a batch run in order; stop at the first failure and answer the rest with `is_error` and `Not executed: an earlier action in this turn failed.`; the model typically ends a batch with an observation call, and the host may attach its own fresh screenshot or tree to the last result. `disable_parallel_tool_use` turns it off. Confirmation checks must run before each call, because one turn can carry several.
- Tab context: results carry a `browser_state` block (URL, title, tab inventory, `state_changes` such as `tab_opened`, downloads reported as entries). This is a useful return-shape detail.
- Training: nothing about being trained for these tools. The docs say the model is trained to resist prompt injection and a classifier scans returned content; the opt-out is by contacting support. [vendor] The statement the owner relies on is not found. Related, outside the browser toolset: Anthropic's programmatic tool calling lets Claude write code (Python, in the code execution sandbox) that calls tools declared with `allowed_callers`; intermediate tool results stay out of the context and only the code's final output enters it. Pending calls time out after about 4 minutes and each REPL cell has a 90 s wall-clock limit ([docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling), accessed 2026-12-04 through a search summary, page not opened in full). Same pattern as the Codex REPL, a different language and host.
- Claude in Chrome (consumer extension): permission modes Manual (approve each action), Auto (safety check each action), Skip; per-site "allow one action / always allow this site / decline"; even under "always allow", downloads, sensitive input and authorizations still ask; some categories are blocked outright (purchases, account creation and others). Anthropic reports about 1% attack success after mitigations in internal tests [vendor claim]. The permissions guide does not describe login, CAPTCHA or takeover. How the extension perceives pages (tree first, screenshot fallback, refs, CDP input) comes from a reverse-engineering gist, not from Anthropic [community, unverified].

### 4. OpenAI

- API computer use guide: Responses `computer` tool returns a `computer_call` with an ordered `actions` array (click, double_click, drag, move, scroll, keypress, type, wait, screenshot); your code executes, returns `computer_screenshot` with `detail: "original"`, loops. For GPT-6 Astra the guide recommends code execution (a function tool that runs Playwright or PyAutoGUI). It says nothing about training. Safety guidance: isolated browser, allowlist, page text is untrusted and cannot grant permission, confirm consequential actions at the point of risk (typing sensitive data counts as transmission), step/time/cost limits. [vendor]
- Codex app docs (in-app browser, `@Browser`): click, type, inspect rendered state, screenshots, downloads, read-only JavaScript page inspection. Built-in browser uses a separate profile, no sign-in persistence from the user's Chrome; the Chrome extension covers signed-in sites. Settings > Browser > Agent permissions holds defaults for browsing, downloads, uploads plus per-site exceptions; admins can restrict origins. Cloud Codex has Take over / Return control. The docs do not mention the REPL, the numbered AX tree, diffs, or `requestUserTakeover`. Those facts come only from the owner's log, so the log is the only evidence for them. [vendor docs; log inference]
- Chrome extension docs: first use of each host asks Allow once / Allow for this site / Allow for all sites (elevated risk) / Decline; allow and block lists live in Settings > Computer Use; "treat page content as untrusted". Takeover and concurrent input: not described. [vendor]
- Atlas: logged-out mode (agent without the user's credentials) and logged-in mode; Watch Mode on sensitive sites asks the user to keep the tab active and watch. A reviewer reported Watch Mode did not trigger in his test and the agent kept going when he left the app [community, Simon Willison]. OpenAI says prompt injection is "unlikely to ever be fully solved" [vendor].
- Corroboration of the log: the REPL plus index shape is corroborated only in part: GPT-6 Astra guidance favors code execution against Playwright; the index-based AX tree with diffs is not publicly documented. [partly verified]

### 5. Other open tools

- agent-browser (Vercel Labs CLI): one line per element, `@e1 [heading] "Example Domain" [level=1]`, `@e2 [button] "Submit"`. Flags `-i` interactive only (recommended), `-u` link hrefs, `-c` compact, `-d` depth, `-s` selector, `--json` (more tokens). Hints for unnamed controls (`icon:`, `data-testid:`, nearby text), iframes inlined to 4 levels, refs survive unchanged elements across snapshots and fall back to a unique same-role-same-name match; ambiguous match fails. `screenshot --annotate` overlays numbered labels. Claims: about 200 to 400 tokens per snapshot against 3,000 to 5,000 for full DOM [vendor site, via search summary]; "up to 97%" is a headline claim in secondary posts. A Japanese engineering blog measured one panel: snapshot 1,806 tokens vs raw HTML 11,498 vs result-only `eval` 85 [community, small]. No diff command documented.
- Browser Use (library, MIT, plus cloud): current design is a persistent Python REPL on raw CDP, with an "Ultrafast" mode acting on accessibility-tree ids, and an MCP mode that exposes one `browser_exec` tool. Its README says domain restrictions are "a guard for an aligned model, not a sandbox", secrets redaction is not a sandbox, and untrusted tasks need a container or VM. Their one-year retrospective cites 71.8% to 82.0% accuracy and 39.2 to 1.9 cents per task [vendor]. Their controlled harness study (same model, grader, tasks, 7 harnesses, 200 tasks) found a 15.1-point spread (62.4 to 77.5), and no statistically significant difference between Browser Harness and Playwright MCP inside Codex; cost $0.73 vs $0.79 per task [vendor-run benchmark, the vendor sells one of the harnesses].
- Stagehand (Browserbase): `act`, `observe`, `extract`, `agent` primitives; trimmed accessibility tree; caching and replay of previously found actions so repeated runs need no model call; self-heal re-infers once on failure. [vendor, version-dependent docs]
- Opera Browser CLI: states a single raw snapshot "can waste" over 100,000 tokens and compresses it (short refs, dropping redundancy); no method or numbers published. [vendor, unverified]
- A WindTunnel comparison (Aug 2026) reported about $0.026 per run for a DOM-only accessibility-tree agent, $0.091 for DOM plus screenshot per step, and $0.108 for Claude computer use [community, single source, not read at primary].
- Skyvern: not researched; no evidence collected. [unverified]

### 6. WebMCP (`document.modelContext`) [spec / vendor]

- A draft from the W3C Web Machine Learning Community Group, not a W3C Standard and not on the Standards Track. Imperative API: `document.modelContext.registerTool({name, description, inputSchema, execute})` (abort signal unregisters), `getTools({fromOrigins})`, `executeTool(tool, args)`, `toolchange` event. The declarative form API is explicitly not part of the specification yet.
- Chrome: early preview in Chrome 146 (Feb 2026), origin trial in Chrome 149; `navigator.modelContext` deprecated in 150 and removed in 152 in favor of `document.modelContext`; `outputSchema` from 159. Chrome 160 is listed for stable on 2027-01-05 (read from the Chrome docs, not an explicit WebMCP ship date). No other browser support was found. [vendor]
- Consumers: browser-integrated agents, extensions, same-origin page agents; cross-origin needs `exposedTo` and the `allow="tools"` permission. Non-browser embedders are not addressed in the spec. The Chrome docs say the API targets local, human-in-the-loop use. A host app that embeds Chromium can list and run tools itself only if the runtime ships the API (the Electron version's Chromium must be new enough and the flag or trial enabled) [unverified for Electron]; Chrome DevTools MCP has experimental `list_webmcp_tools`/`execute_webmcp_tool`, and Codex's log shows a `webmcp` tab capability, both showing that an outside harness can bridge it.
- Adoption on real sites is thin [unverified]. Worth a thin, optional bridge later, not a core dependency.

### 7. Human in the loop

- Takeover: Codex (log) has agent-initiated `requestUserTakeover(reason)` with reason enum, and Codex Cloud has a user-initiated Take over / Return control button. Anthropic's docs and Claude in Chrome help pages do not describe takeover or CAPTCHA behavior. Browser Use cloud has `solve_captcha()`. Atlas: logged-out mode and Watch Mode. No source found describing concurrent user input while the agent acts; the only observation is the owner's of Codex (user can click while the agent cursor moves). [mostly unverified]
- Agent cursor or highlight: Playwright MCP has video overlay helpers (`browser_video_show_actions(cursor?)`, `browser_highlight`, in the devtools capability) [vendor]; agent-browser has annotated screenshots; Atlas shows on-page overlays and a control bar [community]. Public vendor docs for Codex and Claude do not describe a cursor.
- Permissions: the common pattern is per-origin first-use approval with a scope choice (once, site, conversation, all) plus a hard list of actions that always confirm (downloads, sensitive input, purchases, deletion, terms). Codex log, OpenAI Chrome extension docs and Claude in Chrome all match. OpenAI and Anthropic both say page text can never grant permission.
- User complaints (community, thin): agent browsers feel slow (Comet about three minutes for a simple restaurant lookup in one consumer test; Atlas "sluggish" in a review), and the dominant complaints are security (prompt injection, hidden CAPTCHA tricks that led to downloads, Watch Mode not firing). I found no source on complaints about cursor visibility or takeover friction specifically. [community, reviews from late 2025 to 2026]

### 8. Batching

- Anthropic: native multi-call turns, run in order, stop on first failure, observation only at the end. OpenAI: `actions` array per `computer_call`. Codex: JS REPL where `await tab.click(4); await tab.getAXState();` ran in 1.1 s [owner log]. Playwright MCP: `browser_run_code_unsafe` and `browser_fill_form`. Chrome DevTools MCP: `fill_form` and opt-in snapshots. Browser Use: REPL.
- No controlled study found that isolates batching versus one action per call in tokens or latency [unverified]. Mechanical reasoning only: each round trip re-sends context (cache helps cost, not latency), and a skipped intermediate observation saves one tree. The risk is acting on a stale or shifted page, which is why Anthropic ends batches with an observation and stops at the first failure.
- Browser Use's harness result (orchestration moves score by several points; Playwright MCP and Codex-embedded harness no significant difference) says the loop around the tools matters about as much as the tool surface [vendor-run].

## Recommendation (ranked)

### (a) Tool surface for a multi-vendor MCP integration

Discrete tools, ref-based, with a coordinate fallback, a scoped read, per-action opt-in observation and native batching through parallel tool calls. This mirrors the Anthropic toolset, Playwright MCP and Chrome DevTools MCP, which are the shapes every model sees in its docs and ecosystem. Proposed set (about 12 tools):

| Tool | Parameters | Returns |
| --- | --- | --- |
| `browser_open` | `url`, `tab?` | page header plus tree (first observation) |
| `browser_navigate` | `url` or `back`/`forward`/`reload` | header plus tree |
| `browser_read` | `filter?` (`interactive` default, `all`, `text`), `ref?` (subtree), `depth?`, `max_chars?` | tree text, or page text for `text` |
| `browser_find` | `query` (text or role+name), `max?` | matching tree lines only |
| `browser_click` | `ref` or `x`,`y`; `double?`, `button?`, `modifiers?` | short result plus diff |
| `browser_type` | `ref?`, `text`, `submit?`, `clear?` | short result plus diff |
| `browser_fill` | `fields: [{ref, value}]` (text, select, checkbox) | short result plus diff |
| `browser_key` | `key` (chord strings), `repeat?` | short result plus diff |
| `browser_scroll` | `ref?` or `x`,`y`, `direction`, `amount` | short result plus diff |
| `browser_wait` | `text?`, `text_gone?`, `seconds?` | short result |
| `browser_screenshot` | `ref?` or `region?`, `full_page?` | image |
| `browser_handoff` | `reason` (`login`, `captcha`, `other`), `message` | waits until the user returns, then a fresh tree |

Return shape: a header line `Tab 1, "Title", URL`, then the tree or a diff, then a footer with the focused element. One line per node: `[e12] button "Save" (disabled)`; indented by depth; links carry their destination; interactive nodes only by default; refs are stable across diffs for surviving nodes and increase for new nodes. Each action returns a one-line outcome and, by default, a diff of the tree since the last observation (changes `~`, additions `+`, removals as a count), with `observe: "none" | "diff" | "full"` as an optional parameter. A screenshot is never attached to an action result unless asked.

What to avoid:
- Coordinate-only tools as the primary path (today's surface); keep coordinates for canvas and unlabelled content.
- A screenshot on every open and navigate; models treat it as the main observation and pay 1,000 to 1,800 tokens each time.
- Returning the full tree after every action; unbounded `read` output (cap and say so, as Anthropic does at 50,000 characters).
- Silent ref reuse: stale refs must produce an error that names the fix (`re-read the page`).
- Many rarely used tools in the default list; the Playwright README shows how definitions alone cost context. Keep devtools, network, storage out of the default set or behind a flag.
- Model-specific wording; keep names and descriptions neutral so Claude, GPT and Gemini all read them the same way.

Per-call titles: MCP has no standard slot. Add an optional `title` string (short, in the user's language) to every action tool to keep the Codex-like timeline in the UI; do not make it required.

### (b) Single JS REPL tool or discrete tools plus batch?

- Discrete tools plus an optional `browser_batch(actions[])` (ordered, stop on first failure, one observation at the end) are enough for a first version, and the safer one. Evidence for a REPL is that Codex and Browser Use use it and OpenAI recommends code execution for its latest model; evidence against is that Anthropic ships discrete tools and keeps `javascript_exec` disabled by default, and Browser Use itself says its REPL is not a sandbox.
- A REPL is justified only if you need loops, conditionals and extraction in one call, and that is a second stage. It needs: a separate process or VM context with no filesystem or network access except through the browser API, a time and step limit, no access to page secrets, a read-only evaluate, origin gating applied inside the API (not in the model's code), per-call titles, and the first-use manual loaded only when the tool is used. Without this, a page-injected instruction becomes arbitrary code. Not recommended now.
- Where model families differ is unknown: no public cross-vendor study of REPL versus discrete tools exists. Test it on the three target models before building the REPL. [unverified]

### (c) Snapshot format

Text tree from the browser's accessibility information, interactive nodes by default, one node per line with a short ref, role, name, state and link destination, subtree and depth scoping, plus a diff after actions (new refs appended, existing refs kept). This combines agent-browser's compactness (about 200 to 400 tokens per snapshot [vendor claim]), Anthropic's `ref` subtree read, and the Codex diff from the log. Measured comparisons are scarce: the only numbers are a vendor claim (3,000 to 5,000 tokens full DOM versus 200 to 400), one small blog measurement (1,806 tokens for a scoped snapshot against 11,498 for HTML), and Playwright's docs rating snapshots Low and screenshots High. Treat all as indicative; run a Clowdy-side measurement on 5 real pages and count tokens with each model's tokenizer before fixing the format. Do not use JSON (agent-browser documents it as costlier). Do not include bounding boxes by default.

### (d) Ranked moves

1. Switch observation to a ref-numbered accessibility tree with `interactive` default and scoped reads; stop sending screenshots on open and navigate.
2. Act by ref (`click`, `type`, `fill`, `key`, `scroll`) with a one-line outcome plus a tree diff; keep `x,y` as fallback; stale ref returns an actionable error.
3. Add `browser_find` and `browser_read` with `ref`/`max_chars` so the model can ask for less.
4. Rely on parallel tool calls for batching, and add `browser_batch` for hosts that cannot (stop at first failure; confirmation gate before each action).
5. Add per-origin approval with scope (once, conversation, always) and an always-confirm list; page text never grants permission.
6. Add `browser_handoff(reason, message)` and a user Take over button; show a visible agent cursor and highlight, and let the user's input win over the agent's (decide rules).
7. Measure tokens per task on a fixed set of 5 to 10 tasks against current tools, Playwright MCP and, if available, Codex, before and after steps 1 to 3.
8. Optional later: a sandboxed JS tool; a WebMCP bridge when Chromium in the app exposes it; screenshots out of band for the UI.

## Sources (accessed 2026-12-04)

- Playwright MCP README: https://github.com/microsoft/playwright-mcp (raw README fetched) [vendor]
- Playwright MCP snapshots page: https://playwright.dev/mcp/snapshots [vendor]
- Playwright MCP release notes v0.0.43, v0.0.51 via https://newreleases.io/project/github/microsoft/playwright-mcp/release/v0.0.51 (search summary only) [community mirror]
- Chrome DevTools MCP tool reference and README: https://github.com/ChromeDevTools/chrome-devtools-mcp [vendor]
- Anthropic computer use tool: https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool [vendor] (last 16k characters not read)
- Anthropic browser use tool: https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool [vendor]
- Claude in Chrome permissions: https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide [vendor]; launch post https://www.anthropic.com/news/claude-for-chrome (not read, search snippet only)
- OpenAI computer use guide: https://developers.openai.com/api/docs/guides/tools-computer-use [vendor]
- OpenAI browser use docs: https://learn.chatgpt.com/docs/browser.md and Chrome extension docs https://learn.chatgpt.com/docs/chrome-extension.md [vendor]
- OpenAI on Atlas: https://openai.com/index/hardening-atlas-against-prompt-injection ; Watch Mode test: https://simonwillison.net/2025/Oct/22/openai-ciso-on-atlas/ (search snippets only)
- agent-browser: https://agent-browser.dev/snapshots and https://github.com/vercel-labs/agent-browser [vendor]; measurement: https://dev.classmethod.jp/en/articles/agent-browser-output-and-time-measured/ [community]
- Browser Use: https://github.com/browser-use/browser-use (README), https://browser-use.com/posts/one-year-of-progress, harness study summary at https://alphasignal.ai/news/browser-use-shows-tool-design-beats-model-choice-by-15-points [vendor, secondary]
- Stagehand docs: https://docs.stagehand.dev/v4/basics/act and caching pages (search snippets only) [vendor]
- Opera Browser CLI article: https://www.opera.com/ai/articles/how-many-tokens-is-your-browser-agent-burning [vendor]
- WebMCP: https://github.com/webmachinelearning/webmcp , https://developer.chrome.com/docs/ai/webmcp/updates [spec / vendor]
- Playwright MCP vs CLI token posts (Checkly, testdino, others, search summary only): https://www.checklyhq.com/blog/mcp-vs-cli-token-efficiency/ [community]
- Consumer and security reviews of AI browsers: TechCrunch, Consumer Reports, Fortune (search snippets only) [community]

## Open questions

- Does current Playwright MCP still offer incremental snapshots, and under which flag? Read the GitHub release notes and source.
- What does the DevTools MCP snapshot line look like, and what does `click` return by default? Run it once.
- What is the real token size of each format on the same five pages, with the target models' tokenizers?
- Do Gemini and GPT models call a ref-based discrete surface as reliably as Claude does? No public cross-vendor comparison found.
- How does Codex compute indices and diffs, and is its diff baseline per tab? Only the owner's log shows it.
- Can the app's Chromium expose WebMCP (version, flag, origin trial token) without a Chrome build?
- How do the products handle simultaneous user input during an agent action? No public source.
- Skyvern and Gemini's own computer-use or browser tooling were not researched.

## Assumptions and limits

- Page contents came through a summarizing fetch tool, so exact wording and table cells may be off; exact flag names and counts (tool totals, token limits) should be rechecked in the repositories before they enter a spec.
- Several figures come from search-result snippets and were not opened at the primary page: Atlas Watch Mode, TechCrunch and Consumer Reports remarks, Stagehand cache behavior, Playwright release notes, the WindTunnel numbers, the 97% claim, the Playwright 114k versus 26.8k demo.
- Model names and dates in the vendor pages (for example the toolset version strings and the Chrome 146 to 160 timeline) are reported as the pages state them and not independently checked.
- Token-cost claims are mostly vendor or community; none is a controlled, reproducible benchmark. Browser Use's benchmark is run by a vendor of one of the compared harnesses.
- Nothing was run locally and the Codex-specific facts rest on the owner's one-session log in `codex-reference.md`.
