# CLO-1034 broker-only first slice

Task CLO-1034 under CLO-936. Working chat `cht_01MAW43M0FBRNPKH7S036CAYS7`. Tested shared-tree HEAD `220db2a8fc2be17227bba25a0b3d2a16e6f55514` plus the two uncommitted source/test files in [clo-1034-broker-source.sha256](clo-1034-broker-source.sha256). Parent owns final composition and delivery. No source commits, PRs, deployment, live apps or devices.

## Implemented seam

`BrowserBroker.selectScopedController(owner, controller)` is internal injection only, not an agent tool or endpoint. The already-authorized controller supplies BrowserConnection, BrowserHello, projectId, immutable registered place, lifetime, synchronous assertCurrent, and bindLease. Broker checks active run/chat and project consistency; it never manufactures principal or enrollment authority from those fields.

Selection pins the run before the first action, including a controller already dead at selection. Ordinary `open(URL)` and `open(...,{attachSelected:true})` reuse existing lease/action dispatch and staged approval. A scoped lease requires a nonempty first tab ID and preserves it on later results. Its per-lease validator can enforce additional host provenance; validator failures are sanitized so unapproved page content cannot escape through errors.

Loss, revocation, replacement notification, timeout or lease end invalidate pending/staged results and leave a refusal tombstone. Local and hosted attachment attempts cannot replace the selected route. Scoped registration cannot reuse local or hosted connections, and neither can reuse a scoped connection. It never replaces the local singleton socket. Scoped runs refuse native-computer and tab-inventory shortcuts instead of forwarding them to the controller or unrelated local Desktop. Unselected runs retain old behavior. Broker failures change only browser leases, not the run service or other tool providers.

## Lifecycle contract for the coordinator binder

- Validate authenticated execution, originating client, enrollment, device, exact registered project/folder/worktree, controller session/generation and chosen target before calling selection. Metadata is provenance, not authority. No Store-owner inference, URL/recency choice or conversation-route switch.
- Supply a stable connection adapter for the captured controller; never repoint it to a replacement. Replacement must abort lifetime or make assertCurrent throw. The original registration's invalidate callback or broker.disconnect also fences it before any first action.
- bindLease(leaseId) must bind the captured owner/project/place to the remote-only action envelope, and return assertResult plus optional release. Existing local BrowserRequest is unchanged; the binder supplies CLO-1032 place wire outside this seam. Broker sends end to the original connection before releasing the binding, including synchronous revocation during binding.
- assertCurrent is a local synchronous live fence. Real authenticated acquisition and any asynchronous authority validation belong to the binder/composition; the broker is not a second authority registry.
- Disconnect/end never clear refusal. Only trusted closeRun resets it for a completed/newly authorized turn, allowing fresh selection. Do not call closeRun as an automatic reconnect fallback. A fresh lease never replays an old action/result.
- Existing BrowserRepl origin checks and destination approval still own authorization before dispatch/publication. This slice proves ordinary broker staging, not a new approval switch.

## Verification

Final command from apps/daemon: `bun test src/browser/broker-scoped.test.ts src/browser/broker.test.ts src/browser/hosted-agent.test.ts src/browser/hostedAdmission.test.ts test/browser-repl.test.ts --timeout 20000`: exit 0, 226 passed, 718 assertions. New scoped suite: 13 passed, 43 assertions. It covers URL/adopt opening, staged approval, dead-before-first action, pending/late results, tab mismatch, safe errors, role isolation, fresh trusted reset and end-before-release. Existing local, native and hosted suites pass.

Scoped Biome on both files passed. Scoped TypeScript passed using `/tmp/clo1034-broker-tsconfig.json`, extending the daemon tsconfig with only these two include paths and the repository node_modules/@types type root, command `bun run typecheck --project /tmp/clo1034-broker-tsconfig.json`. It preserves the daemon's strict compiler options and resolves imported dependencies.

Full daemon `bun run typecheck` failed in unrelated active `test/backend-browser-tunnel.test.ts`: removed endpoint helpers, open-ok/open-err variants and policy-option mismatches from the performance wire work. No broker errors were reported; those files were not changed. This remains an integration check for their owner, not a full typecheck pass.

Independent read-only review passed after fixing hosted/scoped cross-role registration and reentrant bind-revocation cleanup. Root additionally corrected initial-dead selection, trusted reset, role isolation, actual late-reply IDs and error sanitization during review. No full suite or UI test was necessary for this broker-only source change.

Closest existing coverage is broker.test.ts. The separate adjacent scoped suite is justified by opt-in registration and controller lifecycle scenarios with no production binder. Tests inject the authorized boundary; they do not claim real relay/host authorization proof.

## Remaining wiring and limits

Composition is disabled: no production callers were added. CLO-1032 controller transport and CLO-1033 host adapter remain separate prerequisites. Coordinator must bind actual per-turn authority/place/controller, preserve direct SSH conversation payload routing, and implement sideband admission/retry correlation without inferring authority.

BrowserBroker.connected intentionally remains the local singleton indicator. BrowserRepl's CUA helper connectivity checks do not yet recognize scoped registration; provider-aware recognition belongs to the later integration, while direct broker URL/adopt operations already work. No hosted/repl/daemon/Desktop/transport/wire/performance source was edited. Real Electron/relay, offscreen behavior and end-to-end tool/UI takeover proof remain with integration. CLO-1034 stays In progress.
