# CLO-1020 authorized hosted REPL observation

Continuation from pushed 8443052b9. This bounded slice is verified; overall CLO-1020 remains In progress. No commits, PRs or live changes.

## Ownership

Changes are limited to daemon browser/broker.ts, browser/repl.ts, hosted.ts agent context/takeover paths, hosted-agent.test.ts, test/browser-repl.test.ts, test/hosted-agent-real.ts and this report/evidence. Auto geometry, UI, favicon/capture code and Desktop registration were preserved. Unrelated dirty files belong to other work.

## Admission and approval

Only trusted explicit HostedBrowser.attachAgent admission marks a run opening for adoption. Existing actor/project/session lookup selects an existing tab, and BrowserBroker validates active run/chat/project. There is no session/grant selector in tool input. selectedAttachedOpening refuses ambiguous or inactive admitted state. openAttached clones owner before awaiting, preserving identity if the caller mutates its argument.

REPL adoption precedes browser CUA branches, invokes the existing approveSite origin gate and consumes the staged opening only after approval. Denial discards staged content and ends the grant. Hosted-bound calls cannot use global Desktop inventory, selection or close commands, or silently fall back after revocation. Unsupported inventory/control operations refuse rather than cross runtimes. Ordinary native and non-browser computer actions keep their existing entry points.

## Context and takeover

The context probe remains diagnostic complete:false at the broker boundary, matching native. Internal hosted scope requires two matching Page.getFrameTree results and stable document/event generation. Only a verified HTTP(S) top-only page may be read; framed, opaque or changed scopes fail closed before observation. The read must match the lease's previous probe, and command/result guards retain run/phase/lifetime checks. This slice does not claim complete cross-frame scope support.

Manual viewer navigation/click/scroll revoke the grant before forwarding admitted control. Stream detachment alone retains the target/grant. Closing/revoking invalidates pending work. Hosted observations now include the same target ID metadata that Desktop adds, so REPL recovery can verify tab identity.

Admission remains an internal trusted API: no production UI control, automatic session selection or arbitrary agent-supplied session ID was introduced. The real fixture uses an explicitly chosen actor/project/session and owner; production selection must continue entering through the trusted call site with place/project/run authorization, never through user-supplied tool selectors.

## Verification

- `bun test test/browser-repl.test.ts src/browser/broker.test.ts src/browser/hosted-agent.test.ts --timeout 20000` from apps/daemon: exit 0, 150 tests and 487 assertions
- After the final direct-broker fallback guard and hosted result tab-ID fix, six affected scope/adoption/fallback tests passed (58 assertions), exit 0
- Biome on the six changed TypeScript source/test files: exit 0, no findings
- Independent review passed after fixing early CUA global access, mutable admission owner and diagnostic context compatibility; the final tab-ID correction was self-reviewed and exercised by the real fixture
- Existing native behavior remains covered by the broker/REPL regression tests. No new Electron-specific execution was required: Desktop execution and shared leaf code are unchanged from the earlier verified real Electron45 fixture

Actual disposable Linux command, exit 0:

```sh
docker run --rm --init --name clo1020-granted-real --network none \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json \
  --shm-size 256m \
  --mount type=bind,src=/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy,dst=/repo,readonly \
  --workdir /repo/apps/daemon \
  --env CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
  --entrypoint /usr/local/bin/bun clo1015-chromium-bun:latest test/hosted-agent-real.ts
```

Observed `PASS hosted tab → explicit grant → BrowserRepl observation, detached viewer, held-result takeover`. Real HostedBrowser launches Chromium through its existing production launch path, serves its own fixture page, waits for the frame to verify the target URL, explicitly attaches the existing tab, reads it through BrowserRepl with origin approval, attaches/aborts the viewer, reads again, holds a completed real observation, and performs manual viewer navigation. The pending REPL observation rejects and broker.valid becomes false. No Desktop connection exists in this fixture, so success cannot come from fallback. Read-only repository mount, isolated network, non-root sandboxed Chromium image and disposable profile/container; no Docker1/2 or live service access.

Earlier real attempts correctly denied premature about:blank admission, then exposed missing tab-ID recovery metadata. The fixture readiness wait and hosted metadata were corrected, and the final real run exits cleanly. Evidence hashes identify final changed files; they do not identify the entire environment. No full suite or broad typecheck was run.

## Favicon hook and remaining work

A nonfatal favicon helper can run from HostedTab's existing main Page.frameNavigated branch after updating #url, using the root-session send adapter and captured navigation generation. Discard completion if that generation changed; catch helper failure locally. Keep it outside grant dispatch and Auto geometry. The favicon thread owns the adjacent helper; coordinator owns shared frame/capture schema integration.

This slice verifies internal explicit admission and the existing REPL action path. No production target-selection UI or external admission endpoint is added. Real test exercises BrowserRepl directly; browserTools remains its unchanged wrapper. Viewer detachment/no viewer is tested, not a rendered UI hide gesture. The held observation is gated after real CDP completion and before adapter delivery, proving late-result suppression; command-level revocation is covered by focused tests. Common keyboard/editing primitives, broader hosted actions and verified framed-page scope remain subsequent slices. Automatic navigation-card screenshots may be unsupported in this observation-only attachment; existing recovery now retains target identity. See clo-1020-input-plan.md for the bounded input plan.

## Integration verification

The coordinator tested an isolated snapshot of `e26537d2e` with the six source and test files above. Added the missing type imports and required test session ID. The broker clears its hosted-run marker at terminal cleanup while retaining it on viewer takeover or denied origin approval. The focused suites pass 150 tests with 490 assertions. Daemon typecheck and scoped Biome exit successfully. The sandboxed Chromium fixture with the staged source reproduces the observation, viewer detachment and held-result takeover checks. The evidence file records the integrated source hashes.
