# Computer use through the CLI

> Keep this plan current. A stage is complete only after its checks and review; this shared checkout is integrated and committed by the parent.

**Goal:** Give supported agents one macOS computer-use JavaScript API through the Clowdy CLI, with persistent per-chat bindings, embedded browser and native window control, history, and a temporary visible cursor.

**Approach:** Build the working alpha in coherent batches, using small prototypes for key unknowns. Defer broader security review to final integration while preserving existing boundaries. Run only checks needed to unblock work until the integrated final verification. Keep authority in the daemon and desktop, with the CLI as a session-scoped transport. Reuse the embedded browser's existing approval and lease boundaries. Host a bounded JavaScript context per chat and route native operations to an isolated macOS helper. Validate images independently for the model and history.

**Decisions**

- macOS is the first-release target. Chrome is controlled as a native app; dedicated access to existing Chrome tabs is outside this stage.
- CLI calls carry a short title and code. A chat's JavaScript bindings persist across messages, with a 30-minute inactivity eviction that never interrupts an active call or closes user pages. Recover explicitly when the context is lost.
- Keep the current embedded browser and its site approval, handoff and document identity rules. Do not widen remote control.
- Use a separate original temporary cursor; do not copy the Codex-derived cursor asset. The Munim fixture result supports further evaluation, not a claim about packaging or safe background control.
- Images for a model and images for history are separate outputs. If a provider cannot read the image path, report that limitation rather than claiming delivery.
- Run focused tests and isolated visible fixtures. Do not copy credentials, restart the running application, or modify the user's checkout or profiles. Parent integrates and commits the shared worktree.

**Reuse:** `apps/daemon/src/engine/acp/bridge.ts`, `apps/daemon/src/cli/clowdy.ts`, `apps/daemon/src/browser/repl.ts`, `apps/daemon/src/browser/broker.ts`, `apps/daemon/src/runs/browser-history.ts`, `apps/desktop/src/main/browser/` and `packages/protocol`.

## Stage 0 — Initial CLI route (ready for integration)

The authenticated `computer_js` route invokes the existing browser executor and reports that CLI image delivery is unavailable. The focused bridge test passed at `b0723820e5fc7997f8e6b487a52ea1dd99fba9f9` with uncommitted changes to `apps/daemon/src/runs/browser-tools.ts` and `apps/daemon/test/acp-bridge.test.ts`; no full CLI process or real agent was checked. This slice does not supply persistent bindings or native actions. It is ready for parent integration, not complete: the integrated review and parent commit are pending.

## Stage 1 — Persistent computer session and CLI

**Depends on:** Stage 0.

**This stage:** Add a bounded per-chat runtime and CLI entry. Bind each request to its current authenticated run; stale run authority must not survive into a later message. A lost or interrupted context must fail safely, while idle eviction leaves the underlying pages open. Preserve existing browser authorization and per-call history.

- [ ] Complete
  - [ ] Separate calls in one chat retain JS bindings; other chats cannot access them.
  - [ ] Active calls cannot be evicted; idle context eviction, cancellation, failure and restart have defined recovery.
  - [ ] CLI title, code and browser results flow through existing authenticated transport and history.

**Files**

- `apps/daemon/src/sandbox/engine.ts` — bounded runtime lifecycle and repeated evaluation.
- `apps/daemon/src/browser/repl.ts` — reuse browser actions with current run authorization.
- `apps/daemon/src/runs/browser-tools.ts`, `apps/daemon/src/runs/tools.ts` — session and CLI registration.
- `apps/daemon/src/engine/acp/bridge.ts`, `apps/daemon/src/cli/clowdy.ts` — transport only where required.
- `apps/daemon/test/` — extend relevant browser, sandbox and CLI behavior suites.

**Done when:** Separate authenticated calls preserve bindings and browser access safely, and focused tests establish isolation, eviction, cancellation and recovery.
**Verify:** Targeted checks only when needed to unblock integration; the combined gate and independent review run in Stage 3.
**Commits:** None yet.

## Stage 2 — Native macOS windows and original cursor

**Depends on:** Stage 1.

**This stage:** Expose native window discovery, accessibility, actions and screenshots through the same API. Evaluate a narrowly adapted, licensed helper against the fixture before integrating it into desktop lifecycle and packaging. Its permissions, target identity and cancellation are enforced at the desktop boundary; remote requests remain refused.

- [ ] Complete
  - [ ] Disposable fixture and Finder can be inspected and controlled through the CLI API.
  - [ ] A temporary separate original cursor appears during native actions and disappears on completion or cancellation.
  - [ ] Permission failures, stale targets and helper termination fail safely without affecting user pages.

**Files**

- `apps/desktop/src/main/` — create a computer-use domain for native helper lifecycle; it cannot live in browser views because it targets arbitrary app windows.
- `apps/desktop/scripts/` — helper build and isolated fixture checks.
- `packages/protocol/` — desktop/daemon action and result contracts.
- `apps/daemon/src/` — dispatch through the authenticated session.
- `NOTICE`, `THIRD-PARTY-LICENSES.md` — required attribution for any selected upstream code and dependencies.

**Done when:** A real macOS fixture and Finder flow through the CLI work with an independently inspected cursor and safe recovery.
**Verify:** Targeted native fixture checks under `clowdy with-lock computer-use-visible`; the combined gate and independent review run in Stage 3.
**Commits:** None yet.

## Stage 3 — Images, history and integrated verification

**Depends on:** Stages 1 and 2.

**This stage:** Deliver captures by an existing supported agent image-read path, separately persist safe history images, and verify the combined browser and native flow. Clearly report provider or authorization gaps.

- [ ] Complete
  - [ ] A supported real agent reads a CLI-produced image, or the missing prerequisite and unverified path are recorded.
  - [ ] History preserves title, outcome and permitted image independently of model delivery.
  - [ ] Integrated browser and native flows, timeout, cancellation and stale-session recovery pass; risky work is independently reviewed.

**Files**

- `apps/daemon/src/cli/clowdy.ts`, `apps/daemon/src/engine/tool-result.ts` — model-facing image path and lifetime.
- `apps/daemon/src/runs/browser-history.ts` and relevant tool tests — history and image evidence.
- [prototype.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/research/prototype.md) — exact integrated checks and remaining gaps.

**Done when:** The integrated criteria in `CLO-581` are verified or a concrete external prerequisite is recorded without claiming a pass.
**Verify:** Focused tests, typechecks, scoped lint and real isolated visible/provider flows where authorized and available; independent review, including the recorded security concerns.
**Commits:** None yet.

Current HEAD later moved to `0736a19d82bef17eb306fd034cf362fb74f7fe18` (README-only parent commit). The focused test predates that documentation-only change.

## Working changes and final-review concerns

At `f184e0e1f1088782f1335d096f42d7d12893c258`, with uncommitted daemon and test changes, the CLI path keeps a bounded QuickJS context per broker/chat, releases it after 30 idle minutes, discards it after an error and rebinds browser actions to the current run. Targeted tests observed cross-run binding persistence, different-chat isolation, current-run routing, and failure recovery. Timer eviction, cancellation races, page reattachment across runs and actual concurrent agents remain unverified. `cua.getTab()` currently returns the embedded browser facade; native application control is not implemented.

The CLI can write a requested, validated browser image to a private temporary directory in the agent's environment and returns its path. A synthetic bridge/CLI test compared the bytes. This is not proof that a real provider reads the image; the uncredentialed Codex attempt failed 401. The caller must remove this directory when finished; unattended files currently remain until external cleanup. The history stores the title, script and approved result plus a separate thumbnail. The implications of retaining scripts, output and captures need final review.

Review context reuse for unbounded aggregate memory across chats, callbacks and unresolved promises from earlier calls acquiring a later call's authority, cancellation during initialization or while a host call settles, daemon shutdown, stale refs, and timers racing with new work. The numeric QuickJS async flag and promise wrapper also need compatibility coverage. These are recorded concerns, not evidence of exploit or safe behavior. Do not ship this interim implementation before the integrated security review.

Evidence: `clowdy with-lock tests -- bun test apps/daemon/test/sandbox-engine.test.ts --timeout 20000` exited 0 (4 passed); focused `browser-repl.test.ts` cases for cross-run bindings, current-run routing and failed-call recovery each exited 0; the focused `browser-history.test.ts` case for title/code/output exited 0; the focused `acp-bridge.test.ts` image case exited 0 (1 test, 5 assertions). `bun run typecheck` in `apps/daemon` exited 0; scoped Biome check completed successfully. These checks used the revision above and the then-current uncommitted files; later changes require checking again. No real app, native integration, model, 30-minute wait or full suite was checked in this phase.

## Native candidate, 2026-12-05

On `f184e0e1f1088782f1335d096f42d7d12893c258` with the uncommitted daemon, protocol and desktop changes in this worktree, the candidate routes `cua.listApps()` and `cua.getApp()` through the existing authenticated desktop socket to a per-chat macOS helper. Remote desktop connections refuse the native requests. The helper is adapted from Munim `8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5`, with licenses and provenance in `apps/desktop/native/computer-use/`. It draws a temporary original circle cursor. Build scripts include the macOS binary; actual packaged signing, permission inheritance, notarization and both architectures are not checked.

The helper excludes Clowdy and development Electron targets, requires an accessibility element for typing and scrolling, refuses keyboard shortcuts, refuses typing into common Chromium browsers, and captures only an app's single identified AX window. These restrictions prevent known target ambiguity but mean Chrome keyboard control and multi-window screenshots do not meet the full requested outcome. The separate reviewer initially found Clowdy targeting, unbound keyboard events, stale process cleanup, screenshot identity, missing element IDs and Windows dev-start defects. Source fixes were applied; a read-only recheck confirmed the last three target checks by inspection, not by running the helper.

Verification: `swift build --package-path apps/desktop/native/computer-use --scratch-path /tmp/clowdy-native-candidate -c release` exited 0, with four Swift warnings. `clowdy with-lock native-computer-build -- bun -e 'import { buildNativeComputer } from "./scripts/native-computer"; await buildNativeComputer(["darwin-arm64"]);'` exited 0 and produced the arm64 build candidate. Daemon and desktop `bun run typecheck` each exited 0. The combined locked daemon run of `browser-repl.test.ts`, `browser-history.test.ts`, `acp-bridge.test.ts` and `sandbox-engine.test.ts` exited 0 (82 passed); an earlier combined run failed four sandbox accounting checks until test brokers and idle contexts were cleaned up. The focused desktop `browserControl.test.ts` native local/remote tests exited 0 (2 passed). Focused native cancellation/recovery passed. These use synthetic connections and do not prove the real helper or provider flow. `git diff --check` exited 0; scoped Biome succeeded.

A visible isolated Electron fixture test command was rejected by automatic approval review because it contained an `rm -f` command. The rejected action was not retried or bypassed. Therefore the integrated native flow, actual cursor appearance, Finder, real screenshots, signing, macOS permission behavior, and real-model image delivery remain unverified. The earlier standalone Munim fixture probe is documented in [prototype.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/research/prototype.md); it is not evidence for this integrated candidate. An isolated Codex authentication preflight returned 401. No credentials were copied, no running Clowdy was restarted, and no changes were committed.

Before marking complete: resolve the rejected visible-test action through the parent/user's normal review process; exercise the actual desktop connection, native helper and embedded browser in an isolated app, including cancellation, 30-minute eviction and return to a retained page; verify image delivery with an authorized supported model, clean up temporary captures, finish the target-safety and privacy review, and test the packaged artifact. The parent owns the root README update after verification.

## Integrated candidate and remaining work, 2026-12-05

This section supersedes the older interim descriptions above. The changes remain uncommitted at `f184e0e1f1088782f1335d096f42d7d12893c258`. Persistent per-chat QuickJS sessions, a local desktop transport, a Munim-derived helper, an original cursor, selected-window screenshots, title/code history, temporary image files and explicit cleanup are implemented. Tests cover accelerated idle expiry, the session cap, cancellation, and reattachment without page navigation; they do not establish a real 30-minute wait or a full end-to-end agent session. Event-based input is allowed only while its verified target is frontmost and reports unconfirmed delivery. An explicit AX select-all implementation was verified against the disposable native fixture.

The last integrated candidate is **not ready**. The embedded-browser CLI refuses page reads and actions because the desktop frame inventory reports incomplete; browser reattachment alone cannot establish authorization of cross-origin frames. A frame-complete, document-bound authorization and action fence is still needed. Chrome text input was not observed in a separate-profile fixture. A later direct AX probe of a newly launched two-window native fixture returned two `AXApplication` objects from its `AXWindows` array, not `AXWindow`; both Swift's array cast and direct CFArray access gave the same result. The root cause remains unknown. The helper now rejects such a response before traversing it. Before that guard, the failed fixture read reached the app/system menu and printed user recent-item names into the local test output; no names are reproduced here. This is a real privacy issue observed during testing and must not be treated as a passing native flow. The guard needs independent runtime verification across normal apps, including real Finder and Chrome, as well as a review for equivalent out-of-window paths.

An independent source review found that snapshot IDs could be reused for a different window. IDs now contain a per-helper random generation and a counter that does not reset on observation; its source-only recheck passed. A path-based accessibility-cycle guard was also added and source-reviewed. The late runtime candidate refused the malformed fixture window before the end-to-end CLI test could verify these fixes. Private macOS input APIs, focus changes between check and delivery, retained scripts/results/screenshots in history, callback/session authority across messages, screenshot cleanup after the final call, and packaged-app permission inheritance remain final-review concerns. Capture files are explicitly removable and opportunistically pruned on later use, but unattended files are not guaranteed to disappear after the final call.

Focused checks and the exact visible attempts are recorded in [prototype.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/research/prototype.md). A standalone cursor capture and an earlier isolated desktop-to-helper fixture passed before the last helper changes; they are not an end-to-end or current-build pass. Finder discovery returned a result, but Finder interaction was not checked. The separate Chrome fixture, real provider image reading, packaged build/signing, Intel and embedded-browser end-to-end flow are not verified. Do not change the root README or claim the feature is working until these gaps are closed. The parent handles README integration.

A subsequent source review also identified potentially out-of-window accessibility child edges and foreign-PID window roots. The walk now requires a verified selected-window relationship before reading node content, and window roots must belong to the requested PID. The reviewer rechecked those specific fixes in source; they were compiled but not verified with a malformed-edge runtime fixture.

## Browser alpha alignment and locked-session check

The user directed the computer CLI to use the existing browser alpha approval boundary; this supersedes the earlier decision to refuse all CLI browser content. The persistent CLI now shares the existing top-site checks, post-action destination approval, observations, notices and captures. The previously identified document/frame and input timing risks remain accepted for alpha and are tracked on `CLO-573`; they are not claimed fixed here. An independent source review found no new CLI-only approval regression. Selected local-file attachments do not yet resume across runs: their identity is held by the previous run and a resumed file is refused. Preserve that refusal until identity can be carried safely.

The current macOS console reports its screen locked. A disposable app could not become active, and its own accessibility hit test returned the application object instead of a window. This prevents the requested foreground fixture, Finder and Chrome checks in the current session; the lock has not been bypassed. The earlier successful fixtures ran before the lock was observed, but their lock state was not recorded, so the cause of the malformed AX results is not proven. Resume visible checks when the normal console session is unlocked. The candidate is not ready for integration while those checks and the local-file recovery gap remain.

## Reattachment and happy-path checks, 2026-12-05

The earlier local-file reattachment limitation is superseded by the candidate in this section. A computer session retains the selected URL and browser generation. When ending a desktop lease, the same chat/view/tab retains the selected file only if the original URL, main-frame identity and snapshot generation still match. A resumed lease checks those values again; the daemon requires the same URL and generation and a local-file context before publishing the result. The session's expiry or failure discards its retained identity. The existing alpha probe-to-action race remains tracked on `CLO-573`; this is not a stronger general frame authorization fence.

The user reported the screen accessible; one console-state check returned unlocked. A fresh disposable fixture succeeded through the actual CLI, daemon broker/bridge and Electron desktop connection, including persistent bindings, rejection of a stale native ID, input, fixture result and screenshot. A separate isolated embedded-browser fixture succeeded through the actual CLI and Electron BrowserViews/BrowserAgent, observing and clicking a fixture button and receiving a screenshot. Both use a mock WebSocket server and an explicitly approved loopback site; neither uses the running Clowdy, full daemon authentication, or a real model. A Finder scratch-window check failed with `app returned an invalid accessibility window`; do not claim Finder works or relax its guard without further evidence. The earlier cursor image is from an older candidate, and a real-model image read, isolated Chrome, final packaged signing/permissions and a navigation-race check remain unverified. Parent handles README and integration.

## User correction: CUA API compatibility

The supplied CUA TypeScript interface and examples are the contract. The baseline and exact known deviations are tracked in [compatibility.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/compatibility.md); method aliases alone do not close a row. Browser alpha's existing authorization and the separate `CLO-573` frame race decision remain unchanged. This stage supersedes earlier statements treating coordinate input or standalone screenshots as optional.

- [ ] Implement selected-window native screenshot and coordinate click/drag/scroll without requiring AX observation; bind each target to a verified owner and window identity and refuse ambiguous or changed targets.
- [ ] Adapt the embedded-browser and native target APIs to the supplied method signatures and return/emission behavior, including inventory and tab lifecycle; explicitly report unsupported options/backends.
- [ ] Verify real disposable native and embedded-browser happy paths, Finder where feasible, and focused session/authorization tests. Record any unavailable provider, image delivery, platform and output behavior honestly; independently review changes.

Files: `apps/desktop/native/computer-use/Sources/` for native selection and input, `packages/protocol/src/browser.ts` for dispatch, `apps/daemon/src/browser/repl.ts` for the persistent JS API, related focused tests, and this feature's Briefback documents. Keep all work uncommitted in the shared checkout; parent owns README and integration.

### Compatibility stage evidence

The coordinate screenshot path is implemented and passed a disposable native fixture through CLI/bridge/desktop/helper; the fixture's button click was observed. A Finder scratch window was independently identified by its frontmost PID and title, its screenshot was obtained despite AX failure, and a coordinate click returned without error; its effect was not observed. Drag and scroll returned without error on the disposable fixture, without an observable effect assertion. The current stage remains incomplete: the full browser tab inventory/creation/selection/lifecycle and several signatures and output semantics remain unsupported, as detailed in [compatibility.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/compatibility.md); Finder AX remains unresolved. Do not call this exact parity.

### Follow-up at 32ce27fd9

A fresh integrated native CLI fixture now passed the earlier `setValue` → `selectText` → click sequence; the original mismatch was not reproduced and its cause remains unknown. System Access now retains only a sanitized, structured most-recent helper issue and links confirmed permission failures to the corresponding settings. An invalid AX window is shown as a window-reading issue, not a permission denial. A successful AX status clears an issue only when the helper confirms that it read a window. No app names, window text or raw helper errors are stored in the status.

A separate Finder interaction attempt did not verify the requested scratch window was foreground and stopped before input; do not count it as a behavioral Finder pass. A real provider was unavailable in the isolated environment. Browser tab work continues below; the CUA matrix remains the acceptance list.

The current candidate also creates and inventories multiple embedded tabs and switches stable handles without closing pages. The initial create/observe/click/screenshot flow and a two-page create/list/switch fixture passed via an isolated Electron instance and mock desktop socket. Independent source review found cross-tab queue interleaving and pre-approval URL-disclosure risks; fixes and focused regression tests were rechecked in source. `tab.close()` and other entries listed in [compatibility.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/compatibility.md) remain explicitly unsupported, so this stage is not complete. System Access diagnostics and real native value checks are recorded in [prototype.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/research/prototype.md).

### Current checkpoint

The preceding close limitation is superseded: owned-tab close, beforeunload refusal and URL-less tab creation passed isolated Electron fixtures. Browser text selection passed separate input and simple contenteditable fixtures; independent review rechecked the no-scroll preflight. Remaining contract gaps include rich or offscreen text selection, paste, tab lifecycle markers and browser secondary AX actions. Native added click and scroll options have not had their effects observed. Exact compatibility, real-model screenshot delivery, actual idle expiry, packaged permissions and a verified Finder click effect remain open. See [compatibility.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/compatibility.md) and [prototype.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/computer-use/research/prototype.md) for scope and commands. The user's Figma cursor asset is embedded in the native build, but its one visual check could not locate the overlay and did not verify its appearance or hotspot.
