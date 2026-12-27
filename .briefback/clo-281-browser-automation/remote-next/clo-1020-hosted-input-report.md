# CLO-1020 hosted runtime keyboard

Verified uncommitted slice after shared input ec9762d35 and favicon f49711239. Overall CLO-1020 remains In progress. No live services, viewer edits, commits or PRs.

## Ownership and behavior

Changed daemon browser/hosted.ts input-only paths, hosted-stream.ts control type, hosted-agent.test.ts and test/hosted-agent-real.ts; backend/worker/hostedBrowserStream.ts keyboard revision admission and its adjacent tests; protocol hostedBrowserStream.ts additive keyboard controls and tests. Other dirty files belong to other work. Navigation, favicon, Auto, capture and legacy HTTP implementation remain unchanged.

Granted agent type/key actions use HostedTab.agentInput and the existing shared input primitives. The existing run grant, active phase, lifetime and prior origin/document probe remain mandatory. Fresh top-only HTTP(S) scope must match that probe; framed/opaque/stale scope and non-null refs refuse before input. The primitive clones/validates the existing action shapes and retains the original root CDP session for release even after revocation. Unsafe acknowledgments mark the target unsafe, end its grant and retire/close the original preview; no replacement session or cross-runtime fallback is used. Agent type/key admission remains through the existing broker/REPL contract; no second tool or dispatcher.

Manual keyboard input uses the same primitives after existing stream revision and viewer admission. Invalid bounds are rejected before takeover. Valid input revokes the run grant before dispatch. Revision/lifetime checks repeat around scope reads and primitive completion. Release cleanup intentionally bypasses revoked admission against the original session, then completion is refused if authority changed. No global key listener or client handler is added here.

## Exact CLO-1017 client contract

Use the existing `clowdy.hosted-browser-stream.v1` connection and frame/ack protocol. This is additive to version 1; image framing, existing controls, control-result statuses and byte limits are unchanged. The old HTTP browser-preview schema intentionally rejects keyboard input.

Send the existing control envelope with increasing id and the revision of the frame actually displayed:

```json
{"type":"control","version":1,"id":7,"revision":3,"action":{"action":"type","sessionId":"11111111-1111-4111-8111-111111111111","text":"Hello 世界🙂"}}
{"type":"control","version":1,"id":8,"revision":3,"action":{"action":"key","sessionId":"11111111-1111-4111-8111-111111111111","key":"Backspace"}}
```

- Session ID is the same selected stream UUID, never a run grant or tab/ref selector
- Text maximum: 1024 UTF-16 code units per batch, with the unchanged 8192-byte whole-message ceiling; empty text is permitted by the existing type-action semantics
- Key maximum: 64 characters. Named keys: Enter, Tab, Escape, Backspace, Delete, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home, End (case-sensitive names)
- Modifiers before the key are case-insensitive alt, ctrl/control, meta/cmd, shift, joined with `+`; e.g. Control+Backspace. Ordinary letters/F-keys are outside the manual stream schema; send text through type instead
- No ref, coordinates, target, origin, grant, or arbitrary CDP fields are accepted for these actions
- Use the existing click path to focus the intended document control first. Input affects only the currently focused control in a verified top-only page
- Keep normal frame acknowledgments flowing while awaiting a control result. Worker and tab reject stale revisions as conflict without forwarding input or revoking the agent. A valid manual control triggers takeover
- Handle existing ok/conflict/invalid/unavailable outcomes and stream end behavior. Do not retry failed input, replay on another connection, or fall back to HTTP/native input. An older v1 runtime may reject these additive controls; support is not separately negotiated by this slice, so the viewer must use them only with the updated runtime and handle refusal

The existing viewer stream control method accepts the widened protocol type; its event handling is the CLO-1017 follow-up. Scope events to the hosted viewer/focused editor; do not add global keyboard listeners or intercept address-field editing. No client files changed here.

## Evidence

- Protocol: `bun run test src/hostedBrowserStream.test.ts src/hostedBrowser.test.ts`, 26 pass, exit0; includes valid/invalid text/key bounds and explicit legacy HTTP rejection
- Daemon focused gate: `bun test src/browser/hosted-agent.test.ts src/browser/broker.test.ts test/browser-repl.test.ts src/backend/worker/hostedBrowserStream.test.ts --timeout 20000`, 167 pass, 548 assertions, exit0
- Hosted subset: 11 tests/71 assertions covers Unicode/key pair, stale scope/grant, unresolved refs/bounds, key release after takeover, fail-closed retirement and stale manual admission
- Linux legacy stream file: `bun test test/hosted-browser-stream.test.ts --timeout 20000` in disposable sandboxed container, 29 pass/278 assertions, exit0 (51.4s). Covers navigation, Auto variants, captures, dialogs, idle/viewer lifecycle and favicon behavior. These 29 are platform-skipped on macOS, so the actual Linux result is used
- Daemon and protocol `bun run typecheck`: both exit0
- Scoped Biome eight changed TypeScript files and diff whitespace checks: exit0
- Independent read-only review passed with no blocking findings

Actual real-host fixture:

```sh
docker run --rm --init --name clo1020-keyboard-real --network none \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m \
  --mount type=bind,src=/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy,dst=/repo,readonly \
  --workdir /repo/apps/daemon --env CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
  --entrypoint /usr/local/bin/bun clo1015-chromium-bun:latest test/hosted-agent-real.ts
```

Final exit0: actual HostedBrowser, selected grant and BrowserRepl perform Unicode insertion/editing; manual stream stale revision refuses, then Unicode type/Backspace produce observable input-event readback; viewer detachment preserves the tab and a held observation refuses after takeover. Sandboxed Chromium uses the production launch path and disposable data, non-root image, isolated network and read-only repository. Legacy test used the same isolation with a separate container name. Neither touched Docker1/2 or live devices.

The first keyboard fixture attempted editing after an unsupported automatic screenshot left the REPL requiring recovery; it correctly refused. The final fixture explicitly reads before editing, preserving existing recovery behavior and screenshot scope rather than adding unsupported actions. Existing screenshot/cross-frame limitations remain. No full suite or client visual verification was run. Final hashes in clo-1020-hosted-input-evidence.sha256 identify tested changed files, not the complete environment.
