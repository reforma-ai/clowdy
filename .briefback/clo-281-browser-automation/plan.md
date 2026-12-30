# Codex-style agent browser control

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Agents drive Clowdy's embedded browser the way Codex drives its in-app browser: one JavaScript tool over numbered accessibility text with diffs, a visible agent cursor, a page the user can click in at the same time without taking control, and a collapsed "Used the browser" timeline with a title per call.

**Approach:** The daemon runs the model's script in a QuickJS sandbox that shares its engine with workflows. The script's `tab` methods become broker actions to the desktop, where Electron's main process reads the page through CDP (accessibility tree, stable refs, diffs) and acts by ref. The lease stops destroying the page: the user's input, Stop and handoff become states of the lease, and the chat shows one titled row per call with the screenshot kept out of the model's context.

Why this shape: models behave best on the tool shape they were trained on, and the owner's Codex session shows it ([research/codex-reference.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/codex-reference.md)). Public sources do not confirm the training claim ([research/landscape-agent-browsers.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/landscape-agent-browsers.md)), so Stage 11 measures it on real agents; the old stack stays recoverable from git history if the measurement says no. Anthropic's own browser tool is discrete ref-based tools, but its programmatic tool calling has Claude write code that calls tools in a sandbox with only the final output entering context ([docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling), Python there, a `tab` API in JavaScript here): that supports the shape in principle and is not evidence about this tool.

**Decisions**

- One MCP tool `browser` with `{ title, code }` replaces the eight `browser_*` tools. The owner chose the Codex shape over discrete tools plus a batch call, to avoid one model round trip per step. Revisit if Stage 11 shows a provider that cannot use it.
- The script runs in the daemon, never in the desktop or the page. The sandbox has no files, shell, network, `eval` or dynamic code, and reaches the page only through broker actions. This reuses the workflow sandbox engine ([research/workflow-sandbox-reuse.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/workflow-sandbox-reuse.md)).
- Observation is Chromium's accessibility tree through CDP, one numbered line per node, a full tree on the first call and a `~`/`+`/removed diff afterwards, visible part of the page by default. A ref is derived from `backendDOMNodeId`, never reused while the tab lives, and carries a navigation generation. Shapes and measurements: [research/electron-ax-actions.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-ax-actions.md).
- Actions target a ref (`click`, `typeText`, `pressKey`, `setValue`, `selectOption`, `scroll`) with `x, y` as a fallback. Lookup is our own `find({ role, name, text })` over the stored tree, not `playwright-core`. A script that acts and does not observe afterwards gets the diff appended, so a forgotten `getAXState()` costs no extra round trip.
- The model receives text only. After every acting call the desktop captures a JPEG that goes to the chat row and history, not to the model; the model asks for an image with `tab.screenshot()`. The agent cursor is hidden in the model's image and shown in the chat's.
- Every call carries a required `title` in the user's language. The chat draws one row per call, owned by the daemon, and groups consecutive browser calls as "Used the browser".
- The user's input never revokes control or closes the page. Stop pauses the agent (soft), the agent hands off with `tab.requestUserTakeover(reason)`, and when a run ends the page stays as an ordinary tab that the chat's next run re-attaches to. This replaces the close-the-page takeover that `CLO-546` built, for local control. The CDP debugger stays attached for the lease so the viewport and the cursor survive.
- Build the control stack from a clean slate. Stage 2 deletes the old stack (the eight tools, the result-delivery barrier, the broker's release handshake, the desktop control code), and Stage 3 writes the new control in its own module, `apps/desktop/src/main/browserAgent.ts`. `browser.ts` keeps only what belongs to the embedded browser itself: views, tabs, popups, downloads, permissions, import. Nothing is adapted or kept alive next to the new code (see the Cut list).
- The result-delivery barrier is deleted (`withResultGuard`, `withResultDelivery`, the `/delivery-ack` relay handshake). The user approved: a late result after a pause or takeover does not matter to them while the feature is in alpha, and the barrier was never complete ([direct-control.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/direct-control.md)). The broker's epoch fence and the serial order of handoff replace it.
- The agent cursor is an in-page overlay in an isolated world (closed shadow root, `popover="manual"`), moved before each dispatch. If a page's ability to detect it becomes a requirement, switch to a transparent child window like the Ask overlay (`apps/desktop/src/main/askOverlay.ts`).
- Site access is per origin and per chat, asked the first time. A Settings option, default "Ask once per site", can be switched to "Allow all sites". The user chose this.
- The action contract lives once in `packages/protocol`, with a handshake. The shell (Electron main) ships only with a shell release while the daemon ships by OTA, so a new daemon meets an old main process: the tool must say "update Clowdy" instead of failing on an unknown action.
- The browser manual is delivered in the first result of a run, not in every prompt. The tool description stays two lines.
- Pages need the pane visible, as today. Background (hidden) operation is not part of this plan: hidden navigation failed unexplained in research.

**Unconfirmed choices** (made by the orchestrator, not asked: change them before work starts)

- A fresh sandbox engine per call, no variables kept between calls. Codex keeps a persistent REPL; Stage 11 checks whether real agents rely on it, and the engine layer from Stage 1 supports adding it.
- No question for `localhost` and loopback addresses or for origins that appear in the user's own messages of the chat. No question at all when the chat is in autopilot mode (it never asks the user).
- Grants live in daemon memory per chat and are lost when the daemon restarts.
- One agent tab per chat; popups are denied and reported to the script; downloads are cancelled and reported; file uploads are not offered.
- The manual is sent once per run (turn), not once per chat, because a provider may compact the context between turns.
- A JPEG for the chat of at most 1280 px on the long side, quality 70.
- Local files: the user can already open a `file:` page in the browser (address bar, Files tree menu; commit `322f1ed90`, `browserUserUrl` in `apps/desktop/src/main/browser.ts`). The agent's `goto` stays web-only (`browserUrl`), so an agent cannot open a file on its own; it can drive a file page the user opened. If real agents need to open their own mockups (`.briefback/**/lab/*.html`), add an explicit, per-chat approved path rule in Stage 9 rather than loosening `goto`.

## Alpha scope decision — 2026-12-05

The user prioritizes functional local control on ordinary Electron. Site approval remains best effort for the top-level site, including the destination after navigation. Approval and dispatch are not atomic: navigation can redirect input to another document, and incomplete frame authorization can expose sensitive frame data. Strict document-bound input and complete frame authorization are deferred to `CLO-573`. Remote restrictions and unrelated isolation remain in scope. The previously rejected independent per-document read prototype review is not a passing check and must not be retried or routed around.

On 2026-12-05, Claude Code and Codex independently completed a local menu and form scenario through a temporary daemon and hidden Electron view. A separately built production renderer showed a real site approval card for a redirected local fixture; a synthetic click granted access for the chat, after which Claude completed three browser calls with one approval. This fixture used a custom Electron shell and did not exercise the production main-process window wiring or physical interaction. `CLO-558` still tracks duplicate failed rows; pointer attribution remains open on `CLO-559`. See `CLO-562` and `CLO-560` for commands, hashes and limits.

On 2026-12-05, bounded Claude Code and Codex runs each turned on a local fixture switch, and the server recorded one activation. The daemon reported whole-run token usage; it is not a per-browser-call measurement. The production renderer built at `2c2da7f75` also completed a site-approval flow with Claude in a hidden custom Electron shell. The production main-window IPC and physical handoff remain unverified. The unexecuted, reviewable focused recipe is [visible-handoff](checks/visible-handoff.md). See `CLO-562` and `CLO-560` for the tested hashes and limits.

A 2026-12-05 real Codex failure probe confirmed that one dispatched error still produces a daemon error row and a provider error row. The MCP bridge does not forward a shared provider invocation ID, and concurrent identical calls cannot safely be paired by arguments or order. A validation failure before dispatch has only the provider row and must remain visible. A complete join needs a session-bound invocation identity delivered on both sides by the adapters. A smaller alternative is to defer the daemon row until success and use provider rows for errors, but this removes the live browser row while a call runs and depends on the provider reporting failures. No behavior change has been made; this stage remains incomplete.

A bounded real Codex run through an isolated daemon and hidden Electron window opened and read a loopback fixture, delivered one click and produced five successful timeline rows with thumbnails for five browser calls. Successful provider rows are suppressed only when they are explicitly identified as the Clowdy browser; provider failures and cancellations remain visible, so a dispatched failure may still produce two rows. Native subagent provider rows remain visible. An earlier failed invocation included an undefined-name error; its identifier was not captured. The tool description now documents the `tab` global, but the exact earlier cause remains unconfirmed. The same bounded fixture also passed with Claude Code: five successful calls and five thumbnails, including opening, reading and one delivered click. The broad Electron fixture previously saw a changed global pointer but did not record its source; pointer attribution remains open. See `CLO-558`, `CLO-559` and `CLO-562` for checks and remaining limits.

The integrated alpha remains incomplete. On 2026-12-05, focused daemon, desktop and protocol tests passed on macOS, and a hidden isolated Electron fixture opened, read and clicked a local page, distinguished cursor pixels in model and chat captures, and observed cursor removal. Independent integration and thumbnail reviews fixed handoff and unwanted capture defects. See the task comments for commands, tested hashes and limitations. The full rendered application and other remaining scenarios still need verification.

## Tasks

Umbrella `CLO-551` (inside `CLO-281`). Each stage is a task inside it with its completion criteria; dependencies match the stages.

| Stage | Task |
| --- | --- |
| 1 Shared JavaScript sandbox engine | `CLO-552` |
| 2 Cut the old control stack, one contract, version handshake | `CLO-553` |
| 3 Shared control in a new desktop module | `CLO-554` |
| 4 Numbered accessibility text with diffs | `CLO-555` |
| 5 Element actions | `CLO-556` |
| 6 The `browser` JavaScript tool | `CLO-557` |
| 7 Chat timeline | `CLO-558` |
| 8 Agent cursor and live status | `CLO-559` |
| 9 Site approvals and Settings | `CLO-560` |
| 10 Page events | `CLO-561` |
| 11 Cutover, docs and real-agent checks | `CLO-562` |

Order that avoids edit conflicts: stages 1 and 2 are independent and can start together. Stages 3, 4, 5, 10 and 8 edit `apps/desktop/src/main/browserAgent.ts`, so they run one at a time. Stage 10 was brought forward to supply page events to Stage 6; Stage 8 follows it and adds recovery for isolated tabs. Stage 1 can run beside any of them. Between Stage 2 and Stage 6 agents have no browser tool; the user accepted that because the feature is in alpha, so merges to `next` are not held back.

## Contract (shared by every stage)

Stage 2 turns this into types and validators in `packages/protocol`. Until then it is the reference.

**Tool.** `browser({ title: string 1..120, code: string up to 32 KiB })`. The result is one text block (the returned value, then `log()` lines, then the appended diff when needed), clipped at 24,000 characters with a notice. Image blocks appear only for `tab.screenshot()`.

**Sandbox globals.** `tab` and `log(message)`. `tab` methods and their desktop actions:

| `tab` method | Desktop action | Returns |
| --- | --- | --- |
| `getAXState({ mode?: 'viewport' \| 'full' \| 'interactive', full?: boolean })` | `observe` | header, numbered lines, focus footer, or a diff |
| `find({ role?, name?, text?, max? })` | `find` | matching lines |
| `click(target, { count?, button?, modifiers? })`, `hover(target)`, `drag(from, to, { steps? })`, `typeText(ref \| null, text)`, `pressKey(ref \| null, key)`, `setValue(ref, value)`, `selectOption(ref, option)`, `scroll(ref \| [x, y], direction, pages?)` | `click`, `hover`, `drag`, `type`, `key`, `setValue`, `select`, `scroll` | a short outcome line |

A `target` is a ref or `{ x, y }` in CSS pixels of the viewport.
| `goto(url)`, `back()`, `forward()`, `reload()` | `navigate` | a short outcome line |
| `screenshot({ clip?, fullPage? })` | `screenshot` | an image block |
| `wait(ms)` up to 10,000 | none, a daemon timer | nothing |
| `logs({ levels?, limit? })` | `logs` | buffered console, exception and failed-request lines |
| `dialog.accept(text?)`, `dialog.dismiss()` | `dialog` | nothing |
| `requestUserTakeover(reason, message?)` with `authentication`, `captcha`, `user_requested`, `other` | `handoff` | ends the call; the turn should end |

**Result fields from the desktop** (every action): `url`, `title`, `generation`, optional `text`, optional `image` for the model, optional `uiImage` (the out-of-band capture), optional `userActiveMs`, optional `notices` (a dialog opened, a popup was denied, a download was cancelled, console errors waiting).

**Lease states:** `active`, `paused`, `handed_off`, `ended`. Only a crashed page or an unsendable input release destroys the page.

**Limits per call:** 200 desktop actions, 45 s wall time (below Codex's 60 s default MCP timeout), one pending action per lease, 30 s per action. A timed-out action fails that action and ends the lease softly.

**Model-facing errors** (one sentence each, no stack): `Ref 12 is stale: the page changed. Read the page again.`, `Ref 12 does not exist. Read the page again.`, `Ref 12 is covered by 31 button "Cookie banner". Close or scroll it away first.`, `Ref 12 is outside the visible area and could not be scrolled into view.`, `Ref 12 is disabled.`, `Ref 12 is not visible.`, `The browser tab is not visible. Ask the user to bring it back.`, `The user paused the browser. Ask in chat before continuing.`, `Browser control was revoked`, `Update Clowdy to use the browser`.

## Boundaries with other work

- `CLO-544` (remote isolation, branch `kachurun/isolate-remote-browser-networking`) owns the carrier, proxy and partition for remote environments. This plan does not touch them. `isRemoteLoopback` and the refusal for remote environments in `apps/desktop/src/main/browserControl.ts` stay as they are, so remote actions stay disabled until `CLO-544` proves containment. The sandbox runs in the daemon and uses the same lease WebSocket, so remote control follows once `CLO-544` lands. Both streams edit `browserControl.ts`, `broker.ts` and `browser.ts`: merge the other side before each stage that touches them.
- `CLO-544` assumes that a takeover destroys the page and that results already captured may arrive later. Stage 3 changes the first assumption for local control. Tell the `CLO-544` owner before Stage 3 starts. The second assumption stays true: the `actionId` and epoch fences still drop late results.
- `CLO-546` (local takeover) is merged into `next` and its real-app validation is still open. Stage 3 replaces its takeover semantics; keep its checks that still apply (revoked actions do not repeat, frozen results keep their run attribution).
- `CLO-542` (annotation toolbar) is blocked and unrelated. It will want the agent cursor and the control states from Stage 3 and Stage 8.

## Cut list

What the clean slate deletes, and what it keeps. Line counts are from `74a32d724`.

| Delete | Where | Stage | Why it goes |
| --- | --- | --- | --- |
| The eight tools `browser_open`, `browser_navigate`, `browser_inspect`, `browser_click`, `browser_type`, `browser_key`, `browser_scroll`, `browser_screenshot` and their registration | `apps/daemon/src/runs/browser-tools.ts` (108 lines), `apps/daemon/src/runs/tools.ts` | 2 | Replaced by one tool in Stage 6. Coordinates from screenshots and `innerText` are the shape being replaced |
| The result-delivery barrier | `apps/daemon/src/engine/tool-result.ts` (`withResultGuard`, `withResultDelivery`), `apps/daemon/src/engine/acp/bridge.ts` (`deliveries`, `/delivery-ack`, ticket checks), `apps/daemon/src/engine/acp/mcp-stdio.ts` (delivery ticket and acknowledgement logic), the broker's `delivery()` | 2 | Exists only to fence results after a destructive takeover; the user approved deleting it |
| The broker's release handshake and revoke-by-destruction | `apps/daemon/src/browser/broker.ts` (`#releasing`, `#released`, `#closing`, `takeover`, the `revoke` and `released` messages) | 2 | Replaced by lease states and an epoch (Stage 3) |
| The three copies of the action type | `broker.ts`, `request()` in `browserControl.ts`, `NativeBrowserAction` in `browser.ts` | 2 | One contract in `packages/protocol` |
| The desktop control code | `apps/desktop/src/main/browser.ts` (`controlAction`, `#dispatchInput`, `#takeoverContents`, `revokeControl`, `releaseControl`, `revokeOtherChats`, the takeover hooks on `before-input-event` and `before-mouse-event`, the navigation block in `execute`, `contents.once('destroyed')` bookkeeping) and `browserControl.ts` (`takingOver`, release bookkeeping) | 2 | Rewritten in `browserAgent.ts` (Stage 3). Destroying the page on user input, per-dispatch debugger attach and `inspect` as `innerText` do not carry over |
| The takeover pane copy and state | `apps/desktop/src/renderer/features/browser/BrowserTab.tsx` ("Taking over closes the page...", Take over, Reopen page after a normal end), `BrowserTabState.control.takingOver` in `apps/desktop/src/shared/browser.ts` | 3 | Pause, Resume and Done replace it; the interrupted notice stays only for a crashed page |
| Tests written for the old semantics | `apps/daemon/test/browser-electron.test.ts` (428 lines), `apps/desktop/scripts/check-browser-agent-main.cjs` (218 lines), the delivery cases of `apps/daemon/test/acp-bridge.test.ts`, the takeover cases of `broker.test.ts`, `browser-control.test.ts` and `browserControl.test.ts` | 2, rewritten in 3 | They assert destruction and the barrier |

**Keep**

- The `/v1/browser/control` WebSocket (desktop-initiated, token in the subprotocol) and `BrowserControl`'s connection, and the remote refusal (`browserControlPolicy.ts`, `isRemoteLoopback`, `browser-electron-remote.test.ts`). `CLO-544` owns them.
- The broker's run and chat binding of leases, the `actionId` fence on replies, `closeRun` when a run ends, one pending action per lease.
- The embedded browser itself: `BrowserViews` tabs and views, the `persist:clowdy-browser` session, bounds, popups, downloads, permissions, import, and the visibility checks (`controlVisible`, `checkVisible`, `waitForInitialVisibility`) while the pane must be visible.
- Screenshot history and its UI: `browser-history.ts`, `db/toolImages.ts`, `ToolImage`, `BrowserSitePreview`, the tool group components, the MCP bridge's image and text result plumbing (`withResultImage`, `resultContent`).

**Cases to carry over** into the new tests from the old ones, in new form: a user event during a blocked mousedown (was: destroy the page, now: pause with no stray mouseup), navigation across processes, capture when the pane is occluded, run attribution of rows written after a lease ended, a late reply after a timeout.

## Check rules for every stage

- The owner asked for no tests that steal focus or draw on the screen, and for no restart of the running app. Run real-Electron checks only in an isolated profile, with `app.setActivationPolicy('accessory')`, a window shown with `showInactive()`, opacity 0, off-screen and ignoring the mouse (a `show: false` window drops input and rendering), and `process.on('uncaughtException')` and `unhandledRejection` handlers that print and exit. A probe once opened Electron's native error dialog on the owner's screen because a fixture server threw `EISDIR`: fixture servers must return 404 for anything that is not a regular file. Anything that needs a visible focused window waits for the owner.
- Tests in `apps/daemon` run with `clowdy with-lock tests -- bun test <file> --timeout 20000`; Vitest packages with `clowdy with-lock tests -- bunx vitest run <file>`. Do not run the full suite (`AGENTS.md`).
- UI text follows `AGENTS.md`: no trailing period on a phrase or single sentence, no decorative middle dots, list rows from `@clowdy/components/List`, progress in toasts with `toast.progress`.
- Record the tested revision, the command, the result and what was not checked on the stage's task.

## Out of scope

- Remote environments (`CLO-544`), annotations (`CLO-542`), WebMCP, `playwright-core`.
- Hidden or background operation, several tabs per chat, viewport emulation, file upload, clipboard and content export. Each is a later follow-up once this plan lands.
- Importing the user's real browser profile for the agent beyond what the embedded browser already offers.

## Stage 1 — Shared JavaScript sandbox engine

**Depends on:** None.

**This stage:** The browser REPL needs the workflow sandbox's engine (WebAssembly memory wall, interrupt hardening, error mapping, JSON bridge, host-call launcher) but not its scheduler or replay rules. Move the generic part into its own module and make workflows import it, with no change in behavior. This is a refactor of code another feature owns, so it is its own stage judged only by the existing workflow tests.

- [x] Complete
  - [x] Engine, limits, interrupt hardening, error explanation, value bridge and host-call launcher live in a module that does not import the workflow scheduler
  - [x] The workflow sandbox imports them and keeps the scheduler, `phase`, `budget`, `workflow()`, determinism rules
  - [x] `apps/daemon/AGENTS.md` describes the new module

**Files**

- `apps/daemon/src/workflows/sandbox.ts` — `createEngine`, `hardenInterrupt`, `narrow`, `SANDBOX_LIMITS`, `sandboxStats`, `Execution` (`defineHost`, `launch`, `thrown`, `explain`), `RUNTIME_SOURCE` value-bridge helpers: move the generic parts out, keep the workflow parts
- `apps/daemon/src/sandbox/engine.ts` — create: the browser REPL must not import `workflows/` and its scheduler
- `apps/daemon/src/sandbox/bridge.ts` — create (added in the stage): the value bridge, `JsonValue`, the host-side `assertJsonValue` and `BRIDGE_SOURCE`, the in-script serializer; `apps/daemon/test/sandbox-engine.test.ts` — create: the engine under a consumer that is not workflows
- `apps/daemon/AGENTS.md` — the `src/workflows/sandbox.ts` table row and a row for the new module

**Done when:** The workflow sandbox and service tests pass unchanged with the engine in the shared module.
**Verify:** In `apps/daemon`: `clowdy with-lock tests -- bun test test/workflows-sandbox.test.ts test/workflow-service.test.ts test/workflows-e2e.test.ts --timeout 20000`, then `bun run lint` and `bun run typecheck` compared with the typecheck errors of a clean checkout (earlier checks recorded pre-existing daemon typecheck errors on `CLO-546`).
**Commits:** `2474afad4` refactor(daemon): extract the shared sandbox engine. `src/sandbox/engine.ts` holds the engine, limits, `narrow`, the interrupt hardening and hard stop, `sandboxStats`, the explanation of errors with lines, `checkScript` and `SandboxRun` (host calls, deadline, stop, close); `src/sandbox/bridge.ts` holds the value bridge. `workflows/sandbox.ts` keeps the scheduler, `phase`, `budget`, `workflow()`, `agent()`, the determinism rules and the workflow globals, builds on `SandboxRun`, and re-exports `SANDBOX_LIMITS`, `SandboxLimits` and `sandboxStats`. Branch `kachurun/embedded-browser`, pushed.
**Checked (2026-12-04, at `2474afad4`):** in `apps/daemon`, `clowdy with-lock tests -- bun test` over `workflows-sandbox`, `workflow-service`, `workflows-e2e`, `workflow-workers`, `workflows-skill`, `workflows-key`, `workflows-schema` and `workflows-source` gave 561 pass, 0 fail before the change and the same 561 after it, with those files unchanged; with the new `test/sandbox-engine.test.ts` 565 pass, 0 fail (exit 0); `bun run lint` exit 0; `bun run typecheck` 3 errors before and 3 after, all in `test/git-branches.test.ts`; `rg` finds no import of `workflows` under `src/sandbox`; the in-script runtime source differs from the old one only in four built-in captures (`map`, `then`, `promiseAll`, `MAX_ITEMS`) that now follow the shared helpers; the host-side JSON walker gave the same result and message as `workflows/key.ts` on 41 values and 3 paths; a fresh read-only review found no difference in behavior, messages, limits or exports.
**Not checked:** the full suite, the OTA daemon bundle build, Windows, any real agent run of a workflow, the behavior of a second consumer beyond the three cases of `test/sandbox-engine.test.ts`.
**Found in the code, differs from the plan:** (1) `workflows/key.ts` and `workflows/types.ts` are not edited in this stage, so `bridge.ts` has its own JSON walker, the same rules as `assertJsonValue` of `key.ts` without its strict mode and without building the canonical text: a later change can make `key.ts` import it. (2) `eval`, `Function` and the other refusals stay in the workflow's runtime source with the determinism rules (as decided), so the browser's runtime must write its own. (3) The engine needs `JsonValue` and `assertJsonValue`, which lived in `workflows/types.ts` and `key.ts`, and the plan did not list them. (4) `SandboxRun.fail` no longer lets a `WorkflowCancelledError` pass unwrapped: no path sends one there, because the scheduler rejects calls and the host functions run inside QuickJS callbacks. (5) A root `biome.json` override that forbids `apps/daemon/src/sandbox/**` from importing `workflows/` would keep the boundary: not added, the file is outside this stage.

## Stage 2 — Cut the old control stack, define one contract, add a version handshake

**Depends on:** None.

**This stage:** Delete what the new design replaces so that nothing is adapted: the eight tools and their registration, the result-delivery barrier, the broker's release handshake and the desktop control code (see the Cut list). Then define the actions, results, error codes and lease states of the Contract section once in `packages/protocol`, replacing the three copies of `BrowserAction`, validated on both sides. The desktop sends a hello with a contract version and its supported actions; the broker refuses actions on a connection without a current hello with `Update Clowdy to use the browser`, because the shell ships only with a shell release while the daemon ships by OTA. Until Stage 3 the desktop answers every action `unsupported`, and until Stage 6 agents have no browser tool (accepted by the user: the feature is in alpha).

- [x] Complete
  - [x] The eight tools, the delivery barrier, the broker's release handshake and the desktop control code are deleted
  - [x] Shared types and validators in `packages/protocol`, used by the broker, `browserControl.ts` and the desktop
  - [x] Hello and version check at connect; a connection without a current hello gets the update sentence from the broker
  - [x] The repo builds, lints and typechecks with no browser tool registered; the `/v1/browser/control` socket and the remote refusal are unchanged

**Files**

- `packages/protocol/src/browser.ts` — create: the contract belongs to neither `api.ts` (HTTP routes) nor the daemon, and both the daemon and the desktop main import it; export from `packages/protocol/src/index.ts`
- `apps/daemon/src/runs/browser-tools.ts` — delete; `apps/daemon/src/runs/tools.ts` — drop the registration
- `apps/daemon/src/engine/tool-result.ts` — `withResultGuard`, `withResultDelivery`: delete
- `apps/daemon/src/engine/acp/bridge.ts` — `deliveries`, the `/delivery-ack` route and ticket checks: delete
- `apps/daemon/src/engine/acp/mcp-stdio.ts` — delivery ticket and acknowledgement logic: delete
- `apps/daemon/src/browser/broker.ts` — keep binding, `actionId` fence, `closeRun`, one pending action; delete the release handshake and `delivery()`; add hello handling and the contract types
- `apps/daemon/src/http/server.ts` — `/v1/browser/control`: pass the hello to the broker
- `apps/desktop/src/main/browserControl.ts` — keep the socket and the remote refusal; replace the `request()` validator and lease bookkeeping with the shared validators and the hello
- `apps/desktop/src/main/browser.ts` — delete the control code listed in the Cut list; answer `unsupported` through `BrowserControl` until Stage 3
- Tests: `apps/daemon/src/browser/broker.test.ts`, `apps/daemon/test/browser-control.test.ts`, `apps/daemon/test/acp-bridge.test.ts` (delivery cases deleted), `apps/desktop/src/main/browserControl.test.ts`; delete `apps/daemon/test/browser-electron.test.ts` and `apps/desktop/scripts/check-browser-agent-main.cjs` (re-created in Stage 3)

**Done when:** The old stack is gone, a connection without a hello is refused with `Update Clowdy to use the browser`, and lint, typecheck and the focused tests pass with the contract defined once.
**Verify:** `rg "withResultDelivery|withResultGuard|delivery-ack|takeoverContents|revokeControl|browser_click" apps packages` finds nothing outside tests that assert removal; `clowdy with-lock tests -- bun test src/browser/broker.test.ts test/browser-control.test.ts test/acp-bridge.test.ts --timeout 20000` in `apps/daemon`; `clowdy with-lock tests -- bunx vitest run src/main/browserControl.test.ts` in `apps/desktop`; `bun run lint` and `bun run typecheck` in `packages/protocol`, `apps/daemon` and `apps/desktop` (daemon typecheck compared with a clean checkout).
**Commits:** `366392c10` feat(protocol): the contract in `packages/protocol/src/browser.ts` (16 actions, result, hello, error sentences, lease states, version 1); `6c1e90d71` refactor(desktop): control code cut from `browser.ts`, `browserControl.ts` rewritten to say hello and answer `unsupported`, takeover state and banner removed; `24b46451d` refactor(daemon): the eight tools, the delivery barrier and the release handshake cut, broker checks the hello, Electron tests and script deleted, socket-level tests added; `fdfe11853` fix(protocol): a hello with an extra field is read, not refused; `e6b91ff12` refactor(browser): review tidy-ups. Branch `kachurun/embedded-browser`, pushed.
**Checked (2026-12-04, at `e6b91ff12`):** `rg "withResultDelivery|withResultGuard|delivery-ack|takeoverContents|revokeControl|browser_click" apps packages` found nothing (exit 1); daemon `bun test src/browser/broker.test.ts test/browser-control.test.ts test/acp-bridge.test.ts test/acp-mapper.test.ts test/browser-history.test.ts` 192 pass, plus `test/tools.test.ts test/cli.test.ts test/skills-vocabulary.test.ts` 133 pass; desktop vitest on `browserControl`, `browser`, `browserControlPolicy`, `browserSessionStore`, `browser-permissions`, `browserRendererLifecycle`, the stream browser tests and `features/browser` 58 pass; protocol vitest 38 pass; lint clean in `packages/protocol` and `apps/daemon`; typecheck 0 errors in `packages/protocol` and `apps/desktop`, 3 errors in `apps/daemon` (`test/git-branches.test.ts`, the same 3 as on the clean checkout before the change); an independent read-only review found no defects.
**Not checked:** anything under Electron (no app or Electron was launched), the full suite, the desktop lint finding `ask-overlay.html` `useHtmlLang` (present before this stage, not touched), Windows.
**Left for Stage 3 (found in the code):** the executor in `apps/desktop/src/main/index.ts` (find the window of the chat through `browserActiveChats`, send `browserControlRequested` so the renderer opens the pane, wait up to 10 s for `controlVisible`, refuse while `browserSessionGate.busy`) was deleted with `controlAction`; see `98631cfb3:apps/desktop/src/main/index.ts` lines 551-591. `browserActiveChats`, its IPC, the `browserControlRequested` channel and `BrowserLinks.tsx`'s listener, `BrowserViews.controlVisible` and `Tab.remoteRestricted` (with `#remoteBlocked`, `blocksRemoteRequest`) are kept and have no caller until then. `ToolDeps.browser` and `BrowserBroker.valid` are kept for Stage 6. `browserSessionStore.ts` still parses an `interrupted` flag that nothing writes now (restore ignores it). The broker sends the desktop nothing when a lease ends (the `revoke` and `released` messages are gone): Stage 3 adds the lease-state message. The history rows keep the names `browser_<action>`, which Stage 7 replaces with titled rows. The desktop's hello lists all 16 action names and answers each `unsupported`; the broker refuses an action the hello does not list with the same update sentence. The takeover banner, the Take over button, `BrowserTabState.control` and the interrupted-page notice were removed in this stage (the Cut list put them in Stage 3), so Stage 3 adds the pane state for the new control from nothing.

## Stage 3 — Shared control in a new desktop module

**Depends on:** Stage 2.

**This stage:** Write the agent control from scratch in `browserAgent.ts`: lease states and a per-lease epoch, the CDP debugger attached for the whole lease, and the basic primitives (open, navigate, screenshot, click, type, key and scroll by coordinates) with press and release sent together and the release in a `finally`. Real input on a leased tab is a "user is active" signal, never a revoke. Stop pauses the agent without teardown, handoff is an agent action, and a run's end leaves the page open as an ordinary tab. `browser.ts` keeps the views and exposes a small seam (the tab's contents, bounds, visibility, selection). This replaces the destroy-on-takeover rules of `CLO-546` for local control: tell the `CLO-544` owner first. Remote control stays refused.

**Spaces (decided after this plan, commit `6efad6c14`):** the browser belongs to the space (project), not to a folder or worktree. Every `Tab` in `apps/desktop/src/main/browser.ts` has a `space`; `BrowserViews` shows the shown space's tabs and keeps the others hidden; `new` is refused while no space is shown; cookies and logins stay shared (one session). This stage's agent tab must be created in its chat's space, which is not necessarily the space the window shows: give the tab creation an explicit `space`, and do not show the agent's tab when its space is hidden (the lease keeps running, the user sees it on returning to that space).

- [x] Complete
  - [x] `browser.ts` holds no agent-control code; `browserAgent.ts` reaches a tab through the seam
  - [x] User clicks, keys, scrolls and toolbar navigation on a leased tab no longer revoke or close it; `userActiveMs` appears in results
  - [x] Stop pauses the lease (pending action ends with "paused by the user"); Resume is a user action; both show in the pane
  - [x] `handoff` action moves the lease to `handed_off` with a banner and a Done control; ending the run leaves the page open and the next run re-attaches
  - [x] Action timeout, run end and disconnect end the lease softly; only a crashed page or an unsendable release destroys the page
  - [x] Late or stale results are dropped by `actionId` and epoch
  - [x] Pane text: the control banner no longer says that taking over closes the page

**Files**

- `apps/desktop/src/main/browserAgent.ts` — create: lease, epoch, states, debugger, input primitives, user-active classifier; `browser.ts` is a 1,175-line file of view lifecycle that `CLO-544` also edits, and control must not grow back into it
- `apps/desktop/src/main/browser.ts` — a small seam for the agent module (tab contents, bounds, visibility, selection) and the hooks that feed the user-active classifier
- `apps/desktop/src/main/browserControl.ts` — route actions to `browserAgent.ts`, keep the hello
- `apps/daemon/src/browser/broker.ts` — lease states, soft end, per-action timeout
- `apps/daemon/src/daemon.ts` — the store subscription that calls `browser.closeRun(runId)`: end softly
- `apps/desktop/src/shared/browser.ts` — `BrowserTabState.control`: phase and the pending title
- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx` — banner, Stop, Resume, Done, the interrupted notice for a crashed page only
- Tests: `apps/daemon/src/browser/broker.test.ts`, `apps/daemon/test/browser-control.test.ts`, `apps/desktop/src/main/browserAgent.test.ts` (create), `apps/desktop/src/main/browserControl.test.ts`, `apps/desktop/scripts/check-browser-agent-main.cjs` and `apps/daemon/test/browser-electron.test.ts` (re-created for the new semantics, with the cases to carry over)

**Done when:** In an isolated Electron check a user click lands in the page while an agent action runs, nothing closes, Stop pauses with no stray mouseup, and a finished run leaves the page open.
**Verify:** Focused daemon and desktop tests above, then the isolated Electron check under the check rules (invisible window), recording the tested revision.
**Checks:** On macOS at `0672e98b`, focused daemon tests including the isolated Electron socket check passed (39); desktop tests passed (31); protocol tests passed (38); Biome and desktop typecheck passed after building icons. The isolated BrowserViews fixture passed with synthetic agent and user clicks, Stop, reattachment, hidden spaces, local-file attachment, cross-process navigation and occluded capture refusal. The fixture needs an off-screen warm-up delay. Daemon typecheck still fails on three pre-existing `git-branches.test.ts` errors. Not checked: production window routing through the socket, visible screenshot capture, physical input or Windows. Independent review fixed input, ownership and lifecycle defects; these checks do not prove those untested flows.

**Commits:** `0672e98b` — shared browser control and focused checks.

## Stage 4 — Page observation: numbered accessibility text with diffs

**Depends on:** Stage 3.

**This stage:** Give the desktop an `observe` action that returns the Codex-like text: header, one numbered line per node, focus footer, and diffs against the previous tree of the tab. The formatting, ref assignment, folding, viewport filter and diff are a pure function over CDP JSON so they can be tested on recorded fixtures without Electron. Frames are stitched: same-origin through `frameId`, out-of-process through `Target.getTargets` then `attachToTarget`, with the session in the ref key. Geometry and clickable hints come from `DOMSnapshot` (device pixels divided by the pixel ratio). `queryAXTree` timed out in research: do not use it.

- [x] Complete
  - [x] `observe` modes `viewport` (default, with a "showing N of M lines" footer), `full`, `interactive` (never folded)
  - [x] Refs stable through hide and show and through remove and reinsert of the same node; a clone gets a new ref; refs carry a generation that moves on every main-frame document change and renderer loss
  - [x] Diff lines `~`, `+ (after N)`, `- removed a-b`; `No changes` when empty; baseline reset on navigation, on `full: true` and on a stale ref
  - [x] Role-less clickable elements appear as `clickable` lines
  - [x] Values of password fields are never emitted
  - [x] Record sizes on five pages and compare them with the research table; validate actual token cost on a stable, comparable workload in Stage 11

**Files**

- `apps/desktop/src/main/browserSnapshot.ts` — create: pure tree-to-text, refs and diff, plus the CDP calls; `browser.ts` is already 1,175 lines of view lifecycle, and this part needs unit tests with no Electron
- `apps/desktop/src/main/browserAgent.ts` — add `observe` and `find` actions that call it, using the lease's debugger
- `apps/desktop/src/main/browserSnapshot.test.ts` — create, with recorded CDP fixtures beside it
- [electron-ax-actions.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-ax-actions.md) — record measured sizes next to the research numbers

**Done when:** `observe` on the fixture page returns the documented shape, the menu-open diff is a handful of lines, a reload makes the old ref stale, and the unit suite passes.
**Verify:** `clowdy with-lock tests -- bunx vitest run src/main/browserSnapshot.test.ts src/main/browserAgent.test.ts` in `apps/desktop`, then an isolated hidden-window Electron run on the fixture and on read-only public pages under the check rules.
**Checks and cost decision:** Focused tests and isolated Electron checks passed on macOS, including two frame types, frame scrolling, menu diffs, password suppression, node identity and rejection of an old CDP node after navigation. Measurements cover five pages. The earlier strict character limit did not pass: external URLs now retain scheme and host to distinguish destinations, and the live Wikipedia viewport changed from 70 to 99 lines between runs. The earlier prototype and live-page samples do not provide comparable inputs. Preserve accurate URLs; Stage 11 measures actual token usage on a stable workload. Real stale-ref actions, nested frames, Windows and real providers are not checked here.

**Commits:** `f735239d` — accessibility snapshots, diffs and checks.

## Stage 5 — Element actions

**Depends on:** Stage 3, Stage 4.

**This stage:** Act by ref. Resolve the ref, scroll it into view, check occlusion with `DOM.getNodeForLocation`, then click through the lease's input path. Type with focus plus `Input.insertText`, set values and options with `callFunctionOn` for native `<select>`, and keep coordinates as the fallback for canvas and custom widgets. Element-level calls that do not generate input events need their own guard against a concurrent user. Failures use the exact model-facing errors of the Contract.

- [x] Complete
  - [x] `click`, `type`, `key`, `setValue`, `select`, `scroll` by ref, and `click` by `x, y`; `click` takes a count (double click), a button (right click) and modifiers
  - [x] `hover` moves the pointer first, so `:hover` styles and hover menus react (today's click sends a press and release with no move before it)
  - [x] `drag(from, to)` presses, moves in steps and releases as one uninterruptible sequence, with the release in a `finally`; user input during a drag aborts it and releases. It works on a slider, a sortable list and a canvas in the fixture. Native HTML5 drag and drop needs drag interception (`Input.setInterceptDrags`, `Input.dispatchDragEvent`); the stage's first check probes that in Electron 45, and if it fails `drag` answers `Native drag and drop is not available for this element.` for those elements
  - [x] Stale, missing, covered, off-screen, disabled and hidden refs fail with the contract's sentences, naming the blocking ref when it is in the tree
  - [x] Works on a checkbox, switch, native `<select>`, shadow DOM, a same-origin iframe, an out-of-process iframe and a React-controlled input in a fixture
  - [x] Navigation (`goto`, back, forward, reload) returns the new URL, title and generation

**Files**

- `apps/desktop/src/main/browserAgent.ts` — the click, type, key, scroll and navigate actions from Stage 3 gain refs, occlusion checks, hover and drag
- `apps/desktop/src/main/browserSnapshot.ts` — ref resolution and `find`
- `apps/desktop/scripts/check-browser-agent-main.cjs`, `apps/daemon/test/browser-electron.test.ts` — extend the fixture page and cases
- `apps/desktop/src/main/browserAgent.test.ts`, `browserSnapshot.test.ts` — error-message and resolution cases

**Done when:** An isolated Electron check drives the fixture form entirely by ref, hovers a menu open, drags a slider and a sortable list item, and every failure case returns its exact sentence.
**Verify:** Focused desktop tests, then the isolated Electron check under the check rules.
**Checks:** At `65e1d50d` on macOS Electron 45, the isolated Electron fixture passed with form, React, same- and cross-origin frames, stale refs, hover, scroll, slider, sortable list, canvas, native drag and injected interruption/release. Focused tests passed (43); desktop typecheck and Biome passed. Independent reviews fixed resource cleanup, navigation and interruption races. A stalled action after Stop is detached after a bounded wait; its page remains open and the next run uses a new tab. Electron documents that `sendInputEvent` needs a focused window. Visible-but-unfocused behavior, physical interruption, release after renderer failure, coordinate drags in out-of-process frames and Windows remain unverified; Stage 11 must check them.
**Integration fix:** A same-origin iframe covering a parent target reproduced `Argument should belong to the same JavaScript world as target object`. The agent now reports the covered ref and sends no input. The complete Electron fixture passed three consecutive checks after this fix; the cause of every earlier intermittent failure is not established.

**Commits:** `65e1d50d` — ref actions, drag, and focused checks.

## Stage 6 — The `browser` tool: a JavaScript REPL

**Depends on:** Stage 1, Stage 5.

**This stage:** Add the one `browser` tool whose script runs in the shared sandbox (Stage 2 left no browser tool registered). Each `tab` method becomes a broker action; a script's actions run in order under the per-call limits. The result is text only, with the diff appended when the script acted and did not observe. The manual (the `tab` API, rules for refs and diffs, the confirmation policy for passwords, payments and irreversible actions) is returned with the first call of a run. Errors are written for a model in the middle of a task.

- [x] Complete
  - [x] `browser({ title, code })` with the Contract's globals, limits and result shape, registered for runs with a connected desktop
  - [x] A script that spins, allocates without bound or calls too many actions is stopped without freezing the daemon, and the lease survives
  - [x] Cancellation and Stop reject the script's pending action and end it
  - [x] First call of a run returns the manual; later calls do not
  - [x] An image reaches the model only from `tab.screenshot()`; every other result is text
  - [x] Text results and the one image of `tab.screenshot()` pass through the MCP bridge unchanged

**Files**

- `apps/daemon/src/runs/browser-tools.ts` — create again (deleted in Stage 2): `browserTools`, one tool with a schema of `title` and `code`, wiring to the REPL
- `apps/daemon/src/browser/repl.ts` — create: host functions over the broker, limits, result assembly and manual; it is neither the broker (transport and leases) nor the tool definition (schema and wrapper)
- `apps/daemon/src/browser/broker.ts` — action timeout fails the action; the call's wall clock
- `apps/daemon/src/engine/tool-result.ts` — `withResultImage` only for `screenshot`
- `apps/daemon/src/engine/acp/mcp-stdio.ts`, `apps/daemon/src/engine/acp/bridge.ts` — check that text-only results and the single image pass (no change expected)
- `apps/daemon/src/runs/tools.ts` — registration
- Tests: `apps/daemon/test/browser-repl.test.ts` (create, fake desktop connection), `apps/daemon/test/browser-control.test.ts`, `apps/daemon/test/acp-bridge.test.ts`

**Done when:** A scripted engine run executes a script that opens a page, clicks by ref and returns the diff, a runaway script is stopped, and the model never receives an image it did not request.
**Verify:** `clowdy with-lock tests -- bun test test/browser-repl.test.ts test/browser-control.test.ts test/acp-bridge.test.ts --timeout 20000` in `apps/daemon`.
**Checks:** At `084358fa` after `b4757018`, the daemon/desktop integration ran in an isolated Electron profile. The real authenticated socket carried a fresh REPL navigation, click with observed page effect, AX read and requested full-page JPEG. The combined daemon suite passed 60 tests; the focused desktop suite passed 46. Independent reviews fixed result handling and frame safety. Desktop typecheck and Biome passed; daemon typecheck still fails on three previously recorded `git-branches.test.ts` errors. The fixture uses a test routing callback rather than production window routing. Real providers and the visible app remain unchecked.

**Commits:** `084358fa` — browser REPL and tool; `b4757018` — desktop event handling.

## Stage 7 — Chat timeline: titles, one row per call, "Used the browser", thumbnails

**Depends on:** Stage 6.

**This stage:** One browser call is one row, owned by the daemon: a `running` row when the call starts, the final row with the title, the output summary and the screenshot when it ends. The mapper drops the provider's own row for `browser`. The renderer shows the title as the row label, lets browser rows join a collapsed group headed "Used the browser", and keeps the first-navigation card. Screenshots now arrive as JPEG for every acting call, so the history accepts them and thumbnails come from the same image.

- [ ] Complete
  - [ ] A browser call shows once, live as `running` then settled, labelled with its title
  - [ ] Consecutive browser calls fold into "Used the browser", also in a finished turn, with thumbnails on hover
  - [ ] The history accepts JPEG captures within the existing size caps

**Files**

- `apps/daemon/src/runs/browser-history.ts` — `recordBrowserAction`: running and final rows with title and images
- `apps/daemon/src/browser/broker.ts` — `reply`: accept `image/jpeg`, call the recorder at start and end
- `apps/daemon/src/engine/acp/mapper-core.ts` — `ToolLedger.apply`: drop provider rows named `browser`
- `apps/daemon/src/db/toolImages.ts` — verify JPEG and the per-item caps
- `apps/desktop/src/renderer/stream/toolView.ts` — `describeTool`: browser branch reading `input.title`
- `apps/desktop/src/renderer/stream/turns.ts` — `isRunItem`, `needsAttention`: let browser rows join groups and the finished-turn fold
- `apps/desktop/src/renderer/stream/toolGroups.ts` — `summarizeTools`: "Used the browser"
- `apps/desktop/src/renderer/stream/ToolGroup.tsx`, `StreamRow.tsx`, `WorkingLine.tsx`, `BrowserSitePreview.tsx` — group, navigation card and live label
- Tests: `apps/desktop/src/renderer/stream/BrowserVisuals.test.tsx`, `ToolImages.test.tsx`, `StreamView.test.tsx`, `apps/daemon/test/browser-history.test.ts`, `apps/daemon/test/acp-mapper.test.ts`

**Done when:** A scripted run of five browser calls renders one collapsed "Used the browser" group of five titled rows with screenshots, and no duplicate rows.
**Verify:** `clowdy with-lock tests -- bunx vitest run src/renderer/stream` in `apps/desktop` and `clowdy with-lock tests -- bun test test/browser-history.test.ts test/acp-mapper.test.ts --timeout 20000` in `apps/daemon`.
**Commits:** None yet.

## Stage 8 — Agent cursor and live status

**Depends on:** Stage 3, Stage 5, Stage 10.

**This stage:** Show the agent working. Inject the cursor overlay into the page's isolated world, move it before each dispatch (120 to 250 ms scaled by distance), re-promote it above page dialogs, dim it on pause and remove it at lease end. Hide it for the model's screenshot and keep it for the chat's. The pane shows the current call's title and the Stop control.

- [ ] Complete
  - [ ] The cursor follows the agent's clicks, survives navigation and disappears with the lease
  - [ ] The model's screenshot has no cursor, the chat's does
  - [ ] The pane shows `Agent is working` with the call's title, and Paused and Handed off states from Stage 3
  - [ ] A tab isolated after failed dialog dismissal explains its state and offers safe recovery without giving another agent the unresolved page

**Files**

- `apps/desktop/src/main/browserCursor.ts` — create: the injected script and its controller; `browser.ts` is already too large and the script is plain page code with its own tests
- `apps/desktop/src/main/browserAgent.ts` — move the cursor before each dispatch, toggle it for captures, clean up at lease end
- `apps/desktop/src/shared/browser.ts`, `apps/desktop/src/renderer/features/browser/BrowserTab.tsx` — title and phase in the banner
- Tests: `apps/desktop/src/main/browserCursor.test.ts` (create), the isolated Electron check

**Done when:** In an isolated Electron check the cursor pixel appears in the chat capture and not in the model capture, and the overlay is gone after the lease ends.
**Verify:** `clowdy with-lock tests -- bunx vitest run src/main/browserCursor.test.ts src/main/browserAgent.test.ts` in `apps/desktop`, then the isolated Electron check.
**Commits:** None yet.

## Stage 9 — Site approvals and the Settings option

**Depends on:** Stage 6.

**This stage:** Gate the agent's access per origin. The REPL host checks the origin before `goto` and again after every action or observation lands on an origin that has not been approved, holding the result until the user decides. The question reuses the run's approval card with a site wording and three answers: allow for this chat, allow once, deny. Settings → Browser gets a row, "Ask once per site" by default or "Allow all sites". Local addresses and origins the user wrote in the chat are allowed without a question, and autopilot chats never ask (see Unconfirmed choices).

- [ ] Complete
  - [ ] First `goto` to an unapproved origin parks the run with a site card; the answer is remembered for the chat
  - [ ] A click that lands on another origin is held until that origin is approved
  - [ ] The Settings row switches the behavior and is read by the daemon at call time
  - [ ] Denied calls return a one-sentence error the model can act on

**Files**

- `apps/daemon/src/browser/repl.ts` — origin check before `goto` and after results
- `apps/daemon/src/runs/service.ts` — `askApproval` caller with a custom key, a chat-scoped grant map next to `grants`
- `packages/protocol/src/domain.ts` — the approval `subject`: a site kind with the origin
- `apps/desktop/src/renderer/stream/ApprovalCard.tsx` — site wording and the three answers
- `apps/daemon/src/power.ts`, `packages/protocol/src/power.ts` — the pattern for a daemon-owned setting; add the browser setting beside the closest equivalent, and `apps/desktop/src/renderer/features/browser/BrowserSettings.tsx` for the row (compare `features/settings/SleepSettings.tsx`)
- Tests: `apps/daemon/test/browser-repl.test.ts`, `apps/desktop/src/renderer/stream/ApprovalCard.test.tsx`, `BrowserSettings` test

**Done when:** A scripted run that opens an unapproved site asks once, remembers the answer for the chat, and with "Allow all sites" never asks.
**Verify:** Focused daemon and desktop tests above.
**Commits:** None yet.

## Stage 10 — Page events the agent must hear about

**Depends on:** Stage 5.

**This stage:** JS dialogs block the page's main thread, so every action races a dialog event and the script is told. The current `beforeunload` handler (`showMessageBoxSync`) and the download save dialog would freeze the app on a leased tab: handle them through the lease. Popups are denied and reported, downloads are cancelled and reported, console and failed requests are buffered and read with `tab.logs()`, with a one-line notice in results when errors are waiting.

- [x] Complete
  - [x] `alert` and `confirm` surface in `notices` and `tab.dialog`, and the script can accept or dismiss them; `prompt` is reported as unsupported
  - [x] `beforeunload` and downloads never open a blocking native dialog on a leased tab
  - [x] Popups and downloads are denied with a notice to the script
  - [x] `tab.logs()` returns buffered console, exception and failed-request lines, and results mention waiting errors

**Files**

- `apps/desktop/src/main/browser.ts` — `setWindowOpenHandler`, `will-prevent-unload`, `will-download`: route to the agent module while a tab is leased
- `apps/desktop/src/main/browserAgent.ts` — dialog events, console and request buffers, notices
- `apps/desktop/src/shared/browser.ts` — notices on the result
- Tests: `apps/desktop/src/main/browser.test.ts`, `browserAgent.test.ts`, the isolated Electron check with a dialog fixture

**Done when:** In an isolated Electron check a page that opens `confirm()` and then `window.open` does not freeze the app, and the script sees both events.
**Verify:** Focused desktop tests, then the isolated Electron check.
**Checks:** On macOS Electron 45, the isolated fixture passed confirm/answer, popup, logs, download, beforeunload, full-page capture and handoff navigation. A focused test confirms navigation is refused if the Page domain cannot be enabled. The fixture independently enables Page as a safety watchdog, so it does not prove the actual enabling call on its own. Caught prompt attempts cannot be observed individually; unsupported prompts are announced when control starts. A tab isolated after a failed dismissal needs the recovery UI in Stage 8. Windows and visible-app behavior remain unchecked.

**Commits:** `b4757018` — page events, capture and frame safety.

## Stage 11 — Cutover, documentation and real-agent checks

**Depends on:** Stage 7, Stage 8, Stage 9, Stage 10.

**This stage:** Prove it with real agents and leave the code and docs consistent. Check that nothing of the old stack came back (the Stage 2 search finds nothing), document the broker, the contract and the pane wiring in the two `AGENTS.md` files, and run scripted tasks through at least Claude Code and Codex: open a site, use a menu and a toggle, fill a form on a local fixture, hand off at a login page, with the user able to click in the same page. Count tokens per task. Check whether agents rely on variables between calls and whether the manual is read.

- [ ] Complete
  - [ ] No code of the old stack remains; `apps/daemon/AGENTS.md` and `apps/desktop/AGENTS.md` have browser sections
  - [ ] A recorded real-agent check for Claude Code and Codex, with token counts per task and a result for each scenario
  - [ ] Findings on variable persistence, manual re-delivery and provider differences recorded; follow-up tasks created for each decision they change

**Files**

- `apps/desktop/src/main/browser.ts`, `browserAgent.ts`, `browserControl.ts` — remove anything left unused
- `apps/daemon/AGENTS.md`, `apps/desktop/AGENTS.md` — new browser sections
- `.briefback/clo-281-browser-automation/checks/` — create: the check record, a different kind of artifact from research and plan

**Done when:** A recorded run shows Claude Code and Codex finishing the scenarios through the `browser` tool, with token counts, and the docs match the code.
**Verify:** The scripted scenarios, run with the owner's go-ahead because they need a visible app; plus `bun run lint` and `bun run typecheck` in the changed packages.
**Commits:** None yet.

## Risks

- One row per call (Stage 7) rests on dropping the provider's row; the bridge has no provider call id. If a provider's row is needed for approvals or the working line, keep it and make the daemon row the compact thumbnail row instead; decide with the first real run.
- Hidden-window navigation failed unexplained in research, which blocks any background mode; it is why the pane stays visible in this plan.
- The fixtures in research came from one macOS display and one run each; Windows is untested.
- Token claims for the Codex design rest on the owner's log, not on a measurement of ours: Stage 4 records sizes, Stage 11 measures agents.
- Providers that ignore MCP servers (Pi) get no browser, as today.

## Research

[index](research/index.md): [Codex reference](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/codex-reference.md), [Clowdy seams](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/clowdy-seams.md), [shared control and cursor](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-shared-control.md), [accessibility and actions](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-ax-actions.md), [landscape](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/landscape-agent-browsers.md), [workflow sandbox reuse](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/workflow-sandbox-reuse.md), earlier [direct control](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/direct-control.md).
