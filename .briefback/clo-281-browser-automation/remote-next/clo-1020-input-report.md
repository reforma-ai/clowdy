# CLO-1020 bounded shared input slice

Base: 1f68790d3052ecf366cb0eb729ef7ce2e2cd86db. Verified uncommitted slice. No commits, PRs, live services or production device access.

## Files

- New `packages/lib/src/browserInput.ts`: existing keyEvent, inputAcknowledgement and INPUT_ACK_TIMEOUT_MS moved unchanged; focused-target text/key primitives added
- New `packages/lib/specs/browserInput.test.ts`: 21 focused mapping/input/rejection/revocation tests
- `apps/desktop/src/main/browser/browserInput.ts`: compatibility reexport from the existing lib wildcard subpath
- Existing disposable fixture run.ts, electron.cjs and chromium.cjs under remote-next/clo-1020-fixture: build shared input leaf, test Unicode insertion and editing keys
- Updated clo-1020-input-plan.md and this report/evidence

No edits to BrowserAgent, hosted.ts, hosted viewer, stream/capture/protocol/relay or favicon files. No package manifests or lock changes. Desktop still uses its existing input entry and #pair, including its dialog handling, press/release deadlines, close/quarantine callbacks, revocation guards and native drag/paste/clipboard behavior. It consumes the shared mapping/acknowledgment helpers through the same import path.

## Shared API and daemon integration hook

Import `BrowserInputHost`, `insertBrowserText`, `pressBrowserKey` and optionally `keyEvent` from `@clowdy/lib/browserInput` (already covered by lib's wildcard export).

A BrowserInputHost supplies:

- `send(method, params)`: the already authorized attachment's CDP transport, bound permanently to its original page/root session
- `failClosed(error, phase)`: required unsafe-input cleanup for insert, press or release failure/timeout
- optional `acknowledgementTimeoutMs` (default existing 2000 ms)

Call `insertBrowserText(host, {type:'type', ref:null, text}, check)` or `pressBrowserKey(host, {type:'key', ref:null, key}, check)` after existing ref resolution/focus and user-serial/scope checks. The leaf reuses browserActionSchema limits and clones validated input. It rejects another action type or non-null ref; it does not silently ignore an unresolved target. This is a page primitive, not another agent tool or dispatcher.

Once hosted files are released, adapt `send` to `pipe.send(method, params, grantedRootSession)`. Agent callers retain broker.canAct, preview lifetime and scoped-document checks; resolve/focus any numbered ref first, then pass the focused form. Human viewer callers first perform existing revision admission/manual takeover, revoking the run grant before input, and use the same focused primitive. Keep text/key bounds in the existing action schema and whitelist the planned editing-key subset at the human transport boundary. No new arbitrary-CDP endpoint, session selector or grant input.

The send adapter must allow release cleanup to reach the original page even if admission has since been revoked; never substitute a replacement page. The primitive checks admission before dispatch and after completion, but intentionally does not check between down and required up. It observes a rejected down immediately, dispatches up even for synchronous down failure, waits for release acknowledgment before returning press rejection, and bounds hung acknowledgments. Release failure does not wait on a hung press. `failClosed` must revoke the grant and isolate/retire the unsafe target as the host requires before returning; error propagation alone is insufficient. Total teardown time depends on that callback, while the shared timeout bounds acknowledgment. Do not route native Electron actions through this new pair implementation until explicitly integrating its host callbacks; native #pair remains unchanged in this slice.

## Evidence

- Lib worker: `bun run test specs/browserInput.test.ts` from packages/lib, exit 0, 21 tests covering Unicode, exact/over text bounds, focused refs, mapping/modifiers, wrong discriminants, caller mutation, key pair order, rejected/synchronously thrown presses, rejected/hung release, hung press, revoked admission and post-dispatch revocation
- Lib `bun run typecheck`: exit 0
- Desktop `bun run test src/main/browser/browserAgent.test.ts src/main/browser/browserControl.test.ts`: exit 0, 91 tests
- Scoped Biome on leaf/spec/Desktop adapter: exit 0; diff whitespace check passes
- Independent read-only review passed with no blocking findings after action-discriminant/clone correction
- Final `bun .briefback/clo-281-browser-automation/remote-next/clo-1020-fixture/run.ts`: exit 0, real Electron45.2.1 and sandboxed HeadlessChrome156.0.8078.159

The Electron fixture uses normal BrowserAgent.execute on its real hidden BrowserViews tab: inserts `Electron 🦊é`, sends Backspace through Desktop's unchanged key action/cleanup path, reads `Saved Electron 🦊`, then verifies normal screenshot and takeover behavior. Chromium uses the shared input primitives on the same real debugging-pipe target: inserts `Chromium 🦊é`, Backspace yields `Chromium 🦊`, and actual DOM events are exactly keydown/keyup Backspace. Its existing four renderer sandbox checks, session routing, observation and takeover checks also pass. Test data, bundles and browser profiles are disposable; Docker container is network-isolated and removed on completion. No Docker1/2 or live app was used.

An initial real Electron run emitted a macOS task suppression diagnostic but exited 0; the final rerun passed without that diagnostic. Final file hashes are in clo-1020-input-evidence.sha256; they identify those files only, not the full environment.

Closest existing coverage: BrowserAgent tests verify native cleanup through its public execute entry. The new lib tests cover the portable input API and simulated unsafe host acknowledgments independently of Electron. Real-host success paths supplement those failure tests. No full suite, live viewer/UI interaction or hosted input wiring was run. Native key parsing remains unchanged; hosted/shared keyboard production integration is the next slice after favicon ownership releases its files. Overall CLO-1020 remains In progress.
