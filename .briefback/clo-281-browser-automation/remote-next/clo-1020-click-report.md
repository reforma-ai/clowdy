# CLO-1020 bounded hosted coordinate click

Verified uncommitted slice from 7b20737022f2e40ac3e9ad642431fbd7842acdab. Overall task stays In progress. No commits, push, PR, live app/service or Docker1/2 access.

Changed only apps/daemon/src/browser/hosted.ts agent click/unsafe-input helper paths, adjacent hosted-agent.test.ts and test/hosted-agent-real.ts, plus this report/evidence. Benchmark, viewer, relay, native attachment, production selection, manual input, capture, keyboard, favicon and Auto behavior remain with their existing owners.

## Convention and admission

BrowserRepl's existing click wrapper and Electron BrowserAgent define x/y as viewport CSS pixels. Native #inView applies presentation scaling only at its host boundary. Hosted agent clicks use those CSS coordinates directly without DPR multiplication, image-pixel conversion, normalization or clamping. The existing manual hosted viewer continues using its own normalized0..1/crop mapping unchanged.

The existing click action is admitted only for coordinate targets with single-left defaults (explicit count1/buttonleft/empty modifiers are equivalent). Refs, other buttons, multiple clicks, modifiers and unknown fields refuse explicitly. NaN/infinite/negative coordinates and points at or beyond the current visual viewport edge refuse before pointer dispatch.

A current run grant, active attachment and prior approved top-only HTTP(S) document probe remain required. Fresh scope and visual geometry are checked before move, after move, before press and before success. Geometry includes width/height, scroll offsets and available scale/zoom fields. Guard checks immediately after awaited helpers prevent queued revocation from reaching move/down dispatch or success.

The agent sequence is move→left press(buttons1)→release(buttons0), using the original root CDP session. Press rejection is observed immediately; release is sent without awaiting press and is never skipped by revocation. Shared inputAcknowledgement bounds acknowledgments. Release failure/unconfirmed press or pointer movement invokes the same unsafe-target retirement/end-grant handling as shared keyboard input. A safely released press whose attachment was revoked cannot return success. Already dispatched side effects cannot be undone by revocation; safe release/retirement and withholding late results are the guarantees.

## Verification

- Hosted focused suite: 38 pass, 146 assertions after final production guards; an additional exact400,300 CSS-coordinate assertion passed separately
- Broker/REPL: `bun test src/browser/broker.test.ts test/browser-repl.test.ts --timeout 20000`,144pass/438assertions,exit0
- Daemon `bun run typecheck`:exit0 after correcting a new test table's optional-property annotation
- Scoped Biome3 files and whitespace checks pass
- Independent review found missing caller-side guards after async geometry helpers; fixed and re-review passed with no blocking source findings

Tests cover strict options, boundaries and no dispatch on denied/stale scopes; CSS coordinates unchanged; resize/scroll/zoom changes; original-session release during takeover; rejected/hung acknowledgments and retirement ordering; no successful late result. Existing screenshot/keyboard tests remain in the same focused suite.

Final real sandboxed Chromium run, exit0:

```sh
docker run --rm --init --name clo1020-click-real --network none \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m \
  --mount type=bind,src=/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy,dst=/repo,readonly \
  --workdir /repo/apps/daemon --env CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
  --entrypoint /usr/local/bin/bun clo1015-chromium-bun:latest test/hosted-agent-real.ts
```

The existing BrowserRepl scenario screenshots its approved page, clicks a fixed visible button at50,120, and observes Clicked on the same tab. It also checks origin denial without click entry and holds an actual mousePressed CDP acknowledgment while manual takeover occurs, asserting release and rejection of the pending tool result. The fixture retains previous screenshot, keyboard and viewer lifecycle checks. Final run occurred after the guard correction. Profiles/container are disposable and the checkout is mounted read-only.

Final file hashes: clo-1020-click-evidence.sha256. No full suite, new Electron run or production viewer UI check was needed; native/manual code is unchanged. Refs, modifiers, alternate buttons, multi-click and broader agent navigation remain unsupported in this slice. No second tool/API or implicit cross-device control was added.

## Coordinator verification

The integrated candidate at the same base extracts the press and release sequence into `packages/lib/src/browserInput.ts` for hosted keys and clicks. The evidence manifest covers the integrated candidate's four source and test files. In a disposable checkout, 182 daemon tests with 585 assertions, 21 shared input tests, 75 Desktop agent tests, both daemon and library typechecks, and scoped Biome passed. Sandboxed Chromium passed the real fixture again, including CSS coordinate click, denial without dispatch and held-press takeover. The Desktop check was a focused test suite.
