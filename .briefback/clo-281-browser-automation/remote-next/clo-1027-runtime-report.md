# CLO-1027 real hosted runtime evidence

Continuation from `9bd9a1e0d`, under CLO-1020. This is an opt-in internal adapter; production selection remains disabled pending CLO-1028. See [runtime plan](clo-1027-runtime-plan.md).

## Contracts

`createHostedAdmissionRuntime` composes captured HostedExecutions, current BrowserBroker and HostedBrowser. It does not replace Desktop registration. Only a currently verified worker execution chooses hosted; a previously chosen hosted execution cannot fall back after loss.

For create, the runtime passes the approved URL to a server-created random hosted session and stages the ordinary broker opening. The existing held lease sends the existing navigate action, which awaits bounded committed top-level navigation and returns destination metadata only. The REPL retains destination-origin approval before publishing metadata, text or pixels. Navigation failure after dispatch retires the original target; invalid input is rejected before dispatch. Startup diagnostic and existing pointer cleanup remain in place.

For attachSelected, CLO-1028 must implement `resolveSelected(execution, signal)`. It returns one exact sessionId/tabId/url, a non-secret selection generation, an independent lifetime and synchronous assertCurrent. That source must resolve the UI selector at the authenticated worker boundary against actual principal, backend, machine, enrollment, project/Space, folder/worktree and execution. A session string, URL, recency or hosted metadata alone is not authority. Hosted session lookup does not itself prove current enrollment. Missing/stale/ambiguous resolution refuses.

Selection rotation/close/takeover/revocation must abort the selection lifetime or invalidate assertCurrent. Passive viewer detach and deselection must not abort an established grant. The factory pins the returned target and rechecks it and execution authority before/after awaited calls. It passes the same checks into the hosted action boundary. CLO-1028 still needs actual UI selector admission and same-session display; this slice does not expose new public input or enable the default provider.

## Owned paths

- `apps/daemon/src/browser/hosted.ts`: agent create/navigation/inspect hooks and shared preview allocator
- `apps/daemon/src/browser/hostedRuntime.ts`: optional trusted adapter composition
- Adjacent focused agent/runtime tests and separate `apps/daemon/test/hosted-runtime-real.ts`

No viewer/control handshake, pointer transport, worker scheduling or benchmark edits belong to this slice. Other dirty files are independent work.

## Verification

Focused checks completed on the owned uncommitted candidate while integration HEAD advanced to `8dda11615808ac56367e713e54daf8e207dddbeb`:

- `bun test src/browser/broker.test.ts test/browser-repl.test.ts src/browser/hostedAdmission.test.ts src/browser/hosted-agent.test.ts --timeout 20000`: exit 0, 213 passed, 675 assertions
- Final targeted navigation filter: exit 0, 9 passed, 28 assertions (agent worker evidence)
- `bun test src/browser/hostedRuntime.test.ts --timeout 20000`: exit 0, 2 passed, 3 assertions
- Daemon `bun run typecheck`: exit 0 after fixing test-only UUID and this annotations
- Scoped Biome on five owned source/test files and diff whitespace check: exit 0
- Independent source review: no blocking findings, source hashes hosted.ts `22a70912` and hostedRuntime.ts `f19549c6`; requested selection revocation coverage added and verified in final real fixture

The [real fixture report](clo-1027-runtime-fixture.md) records exact container command, image and tested source hashes. No full suite was run. No commit, push, PR or live deployment was performed. The separate fixture extends beyond `hosted-agent-real.ts`: real authenticated worker chat-start capture, Store-backed ordinary computer tool composition and the existing origin approval boundary, rather than a synthetic owner/no-Store attachment. It uses disposable sandboxed Chromium and separate dynamically assigned ports, not benchmark assets or live devices.

Final real authenticated worker / ordinary computer tool / sandboxed Chromium run: exit 0, 1 test, 41 assertions. Added stale trusted resolver refusal before attachment and selection-lifetime rotation revoking an established grant while execution remains active. Frozen production hashes unchanged. Final fixture types and scoped lint pass. Exact owned candidate hashes: [clo-1027-runtime-source.sha256](clo-1027-runtime-source.sha256).

The coordinator reran the isolated candidate at `8dda11615`. All five scoped hashes matched. The authenticated Chromium fixture passed with 41 assertions again. Combined browser regression suites passed 215 tests with 678 assertions. Daemon typecheck and scoped Biome passed. The real fixture supplies server-side test selection and does not prove a viewer selector or a rendered approval dialog.
