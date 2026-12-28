# CLO-1028 disposable panel and approval proof

Closest reusable proof is `remote-next/real-ui-clo1017`: actual HostedBrowserPage and HttpTransport over a controller-approved enrolled backend relay, Vite HTTP/WebSocket proxy, hidden Electron `scripts/screenshot.ts`. Existing `apps/daemon/test/hosted-runtime-real.ts` proves authenticated execution/runtime actions but mocks user approval decisions and supplies an internal resolver. It cannot prove actual selector UI or normal approval rendering, so this separate fixture is justified.

## Actual approval path

`RunService.approveSite` creates an ordinary stream approval via askApproval. `ApprovalCard` renders its real subject and available decisions; `StreamRow` and ConversationView connect it to the ordinary `run.decide` command. A fixture can render that same component with the actual stream item returned by `HttpTransport.getItems({runId})` and send decisions through `transport.command({type:'run.decide',runId,approvalId,decision})`. This proves the real card and transport/authorization without claiming the complete conversation shell is rendered.

Localhost URLs never prompt: approveSite automatically allows loopback. It also allows visual-review/full policy and origins explicitly named in the user's message. Use a container-only host alias `approval.clo1028.test` mapped to127.0.0.1, policy Off with visual review false, and no URL in the user prompt. The loopback HTML service stays inside the disposable network; the alias is not an external service. No approval spies or seeded decided stream rows are acceptable in this proof.

Use ScriptEngine's actual `turn.call('computer_js',...)` from normal driver launch rather than invoking toolsFor manually. The driver must receive the optional hosted provider through the stage's trusted composition. The authenticated chat command starts the execution, the existing approval UI admits its origin, and the server creates or adopts the selected session through CLO-1028's actual selector source. New UI code must consume the same session identity, not open a lookalike URL.

## Fixture boundaries

Own new files only in this folder and, if needed, a separate daemon test helper. Reuse existing fixture functions read-only. No benchmark changes, shipped source edits, existing Docker1/2, live app/device/window focus, commits or PRs. Allocate dedicated Vite5889/relay5891 only after checking availability; actual Chromium stays non-root sandboxed with read-only repository mount. Keep generated connection credentials in an ephemeral ignored file and remove them on teardown; never put them in reports.

Expected separate checks: first goto create and later same-tab navigation; selected manual tab adoption preserving identity/URL; hide, place switch/return and passive viewer detach; manual takeover, close and transport loss; stale principal/device/place selector refusal; run-end grant release with tab retention. A sandboxed Chromium screenshot plus inspected actual panel/approval screenshots are required for a visual claim. Exact contract for trusted selection and UI provider is pending with the daemon/UI owners; current files are research, not completed proof.
