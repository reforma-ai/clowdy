# CLO-1028 supported Linux default activation

Baseline `98f46fe5b27c5584de569041c12e5d29350818c8`, plus the exact uncommitted delta in [clo-1028-default-source.sha256](clo-1028-default-source.sha256). No commit, push, PR, deployment or live device change. Coordinator delivers.

## Activated path

Normal Linux daemon startup now constructs the hosted target provider and advertises it only through the existing authenticated worker negotiation with v1 execution grants. Only private proofs carrying both the backend client identity and callable acquisition hook pin a turn to this provider. Both existing browser intents and the Browser panel use the reviewed executor, grants and origin approval. Chromium discovery, installation checks, retention, input and streaming implementations are unchanged.

Explicit `enableHostedBrowserTargets:false` keeps the provider absent and omits its operation. Non-Linux hosts cannot enable this hosted implementation, even with true. Direct/non-worker, old-relay and incomplete-capability turns keep the preexisting provider path, including native tab-list/resume behavior. No native-routed Desktop agent admission was added.

A negotiated modern turn remains hosted-required when acquisition is denied/lost. An additional race was closed: if scope/enrollment validation already fails before the capture snapshot, the active modern turn keeps a refusal marker without acquiring authority. It cannot fall into another runtime. This marker grants no capability.

Owned implementation: daemon.ts default/platform gate; hostedExecution.ts capability/refusal condition; new hostedExecution.test.ts. README/changelog only qualify supported Linux and retain awaiting-integration status for coordinator delivery. Existing disposable fixture entry points remove explicit true and add default/override/modern-viewer evidence. Other dirty files are unrelated.

## Verification

- Focused capture/runtime/native REPL/real worker suites: 105 passed, 352 assertions, exit 0 before the final pre-capture-loss edge fix
- Final changed-edge and runtime refusal tests: 11 passed, 27 assertions, exit 0
- Final daemon typecheck and scoped Biome on all three source/test files: exit 0
- Independent source review passed initially and after the final edge fix, no blockers
- Standard Linux disposable enrolled relay startup, without explicit true: real approval, Preview-to-SidePanel, same session across hide/worktree switch/return passed; screenshot inspected by root
- Explicit false: 1 test, 5 assertions, exit 0; provider and advertised operation absent
- Actual hidden Electron viewer: modern pointer down/up and textarea typing received displayed-revision acknowledgments; next normal agent tool refused after takeover and transport disposal
- Final default scoped Chromium capture/input/takeover/close after the edge fix: 1 test, 17 assertions, exit 0

Exact fixture commands, source hashes, modern acknowledgment records, screenshot paths and cleanup: [default-report.md](clo-1028-fixture/default-report.md), default-evidence.sha256, default-final-scoped.sha256 and modern-observed.json in that folder. Positive UI/modern checks preceded only the final hostile pre-facts edge change; their source paths were unchanged. The final scoped Chromium rerun and focused regression cover the exact final capture delta. Earlier both-intent and no-request revoke proofs remain in combined-report.md.

No full suite or redundant app suite ran; app/viewer source is unchanged from the reviewed baseline, with actual renderer compatibility checked above. Containers/network/Vite/temp credentials were cleaned up. No Docker 1/2 or live user windows. No remaining blocker for the supported negotiated Linux path; older/direct paths intentionally retain their earlier behavior.
