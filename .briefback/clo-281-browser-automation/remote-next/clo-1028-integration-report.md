# CLO-1028 authenticated grant and panel integration

Continuation of the [disabled scaffold](clo-1028-scaffold-report.md). Dependency CLO-1031 is committed at `ce116a533e2fb4aa42c0a9f1946fd0e9d1d8c205`. This slice remains uncommitted; no live deployment. Default production opt-in stays false pending the coordinator's combined gate.

## Authority and composition

HostedExecutions.stage starts acquisition synchronously from the committed authenticated first/resumed turn, before launch or command response. Rollback and queueing cannot mint or replace the active turn. The worker's pending-request wait protects an already-started acquisition. First tool use never mints through a captured request after it ends.

SharedHostedGrant gives that one grant separate execution and presentation owners. Completion releases execution; a retained session keeps its owner until close/idle/authority loss. Late acquisition after all owners disappear releases immediately. Scope-construction failure and failed opening release their owner. No per-frame acquisition, second authority registry or silent renewal. Stable session identity uses originating client/project/enrollment scope, never a unique grant handle.

Both intents await acquisition and live verification. Failed active acquisition pins hosted unavailable rather than choosing native before first use. Subsequent use/publication rechecks authority. Current request identity is matched through the private authenticated proof without another lease. Revocation reaches the grant after HTTP and viewer sockets end.

Daemon composition uses enableHostedBrowserTargets, default false. Automatic runtime injection applies only to captured hosted executions, preserving native list/resume. Worker target support requires configured provider and negotiated grants; HttpTransport requires explicit target+stream operations, clearing support on older bindings. Coordinator owns the final Desktop legacy guard. Direct/unverified hybrid starts gain no hosted authority.

The target metadata route is admitted on the existing interactive dispatcher through the same HTTP owner/scope handler, not a fallback or parallel action API.

## Checks

Independent review found and closed scope-construction release leakage and selected admission bypassing pending acquisition. Earlier selection races remain covered. Final source review found no blockers.

- Daemon agent/targets/runtime/grant/capture/REPL: 157 passed, 551 assertions, exit 0
- Interactive target route: 1 passed, 2 assertions, exit 0
- Daemon typecheck and scoped Biome passed
- HttpTransport negotiation: 13 passed, app types and scoped Biome passed
- CLO-1031 task records independent authority/revocation and protocol proofs; coordinator owns worker negotiation and Desktop legacy guard checks

No full suite. Exact candidate hashes: [clo-1028-integrated-source.sha256](clo-1028-integrated-source.sha256). Final real fixture evidence: [combined-report.md](clo-1028-fixture/combined-report.md) and its checked hash manifest.

## Real combined proof

The fixture uses actual authenticated commands, normal ScriptEngine computer tools, normal approval, HttpTransport endpoints and sandboxed Chromium. No equivalent authority or createAgent interception.

Observed: first tool only after starting HTTP body fully ended; actual Allow once; run-created tab retained after engine finish and hide/show; manual open/select then attachSelected retained exact tab/document; all viewers/transports disposed before real client revocation push-aborted active execution with no worker request. Actual BrowserSitePreview click opens actual SidePanel using real enrolled RootStore and registered place. Real worktree switch clears the old view, return restores exact target.

Same-user second-client, wrong registered-worktree and wrong-tab requests refuse metadata; original valid target unchanged. Final fixture report records exact commands, hashes, screenshots and matrix limits. Root inspected full-panel.png.

Final scoped real-provider takeover/close test passed: 1 test, 17 assertions, exit 0. Normal tool actions clicked the input, inserted Unicode and applied editing keys. Manual takeover preserved `Keep this form 世界!`, withheld held real screenshot pixels, retained the exact tab/document for the authorized viewer, and explicit close made resolution refuse. This takeover uses authorized legacy HTTP manual admission; modern WebSocket revision behavior remains separate existing regression evidence.

Actual Preview/SidePanel and registered-worktree return screenshots were inspected by root. The combined fixture report records exact tab/session IDs, endpoint refusals and cleanup. All own containers/networks/Vite processes stopped and temporary credentials deleted. No live apps, user windows, Docker 1/2, commits or PRs.

The opt-in combined gate passed these scenarios. Default production enablement remains false for coordinator rollout review. Direct/hybrid starts lacking verified worker capture remain outside hosted admission; routed-native Desktop agent control remains CLO-936. Different-device/non-owner relay refusal is reused from CLO-1031 evidence, not claimed as a new physical-device test here.
