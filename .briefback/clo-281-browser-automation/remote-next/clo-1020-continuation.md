# CLO-1020 continuation after 9500dd233

## Shared leaf

The sole canonical observation implementation is now `@clowdy/lib/browserObservation`, covered by lib's existing `./*` export map. It exports BrowserSnapshot, observeBrowserPage and BrowserObservationHost. Snapshot implementation lives under `packages/lib/src/browserObservation/snapshot.ts`. The former Desktop observer/snapshot source files are removed; Desktop production imports, the existing adjacent tests and the disposable fixture now consume the shared implementation. No forwarding copy or second dispatcher is introduced.

The only dependency/lock changes are `@clowdy/protocol: workspace:*` in packages/lib and the corresponding Bun workspace lock entry. Protocol currently depends only on zod, so this adds no package cycle. Both apps already depend on lib. Daemon must import the leaf, never lib's root.

Verification after relocation: 107 Desktop focused tests pass; lib `bun run typecheck` passes; Biome passes eight changed files; frozen lock validation passes. The disposable fixture exits 0 using the normal Electron45.2.1 BrowserAgent entry and shared observation over sandboxed HeadlessChrome156.0.8078.159. Detailed scope/limitations of that fixture remain as in clo-1020-report.md. Earlier SHA-256 evidence records the first extraction; relocation evidence will be recorded separately.

## Input boundary

See `clo-1020-input-plan.md` for the bounded text/editing-key follow-up and preserved native cleanup semantics. This slice does not broaden hosted human transport or wire unsupported actions.

## Explicit hosted attachment

Implementation and verification in progress. No live routing is enabled and Desktop registration must remain unchanged. The next caller must explicitly bind an existing hosted tab to the admitted run through BrowserBroker's existing action/result contract. Report exact API and tests here after verification.

## Verified hosted adapter result

BrowserBroker.openAttached grants an explicitly supplied connection through the existing private open/action/reply path. releaseAttachment revokes that connection. canAct checks original run ownership and active phase. Desktop registration remains intact; a hosted-granted run cannot acquire a second Desktop lease.

HostedBrowser.attachAgent(actor, projectId, sessionId, broker, owner, signal) selects the existing actor/project/session preview and returns leaseId/release. It acknowledges opening only at the current URL and observes through HostedTab.agentObservation and the canonical lib leaf. Its guard checks preview lifetime, signal, cloned original owner and active broker phase. The grant retains the same tab independently of viewer idle/stream state. Existing pipe events additionally invalidate the snapshot on main-frame navigation; Auto geometry and presentation stay unchanged. Only open/observe are advertised; no new tool or copied switch dispatcher.

Worker verification: bun test src/browser/hosted-agent.test.ts --timeout 20000 exits 0 from apps/daemon (2 tests, 40 assertions). Real HostedTab with recorded CDP responses runs through the existing broker grant/action/reply contract without a viewer. Tests cover foreign owner refusal, held-result revocation, Desktop registration preservation, second Desktop attachment refusal and paused canAct. HostedBrowser.attachAgent's actor/session lookup and lifetime wiring are source-reviewed only, not executed.

Existing broker suite: 55 pass, one failure in consumes staged openings without publishing their contents to history (cursor expected 5, got 6). The worker reproduced it using unchanged HEAD broker source in temporary adjacent baseline module/test, then removed both. This is a recorded failing baseline, not a clean broker gate. Scoped Biome passes broker.ts, hosted.ts and hosted-agent.test.ts. Independent review found the asymmetric second-attachment defect; corrected code passed re-review with no remaining blocking findings.

Remaining: explicit authenticated admission and adoption of the external lease in repl, which currently maintains private lease/context-probe state. Satisfy its existing context/probe contract before claiming hosted control through the agent tool. No automatic routing was added. Manual viewer takeover must call release before input; that caller is unwired. Actual granted-viewer hide/disconnect, terminal-run interruption integration, hosted input/screenshot actions and Chromium159 compatibility are not verified. The real two-host fixture separately proves the shared leaf and stopped-screencast independence.

Ownership: lib leaf/snapshot and internal dependency/lock; Desktop agent/lease/element and adjacent test imports, removed former observer/snapshot modules; daemon broker and hosted agent additions plus hosted-agent.test.ts; fixture run.ts and continuation/input-plan/evidence documents. Unrelated dirty changes, including Auto geometry, remain their original writers' work. No commits, push, PR, live changes or Docker1/2 use. CLO-1020 remains In progress. The first report's old Desktop source paths and hashes describe its historical slice; continuation evidence identifies current files.
