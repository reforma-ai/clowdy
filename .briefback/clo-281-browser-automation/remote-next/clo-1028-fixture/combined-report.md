# CLO-1028 combined real authority and panel evidence

Supersedes equivalent-authority limits in visual-report.md for the checks below. Exact tested source hashes: combined-evidence.sha256. Fixture stage owns only new files in this folder. No shipped source, benchmark or live app changed. Production remains disabled outside the disposable opt-in fixture.

## Actual integration

The daemon uses enableHostedBrowserTargets:true with the real CLO-1031 provider, execution capture/shared grant, targets service and runtime. No runtime delegate/createAgent metadata wrapper remains. Authenticated worker chat.send launches ScriptEngine's existing computer_js tool. Its first tool waits until the starting HTTP response is fully consumed plus100ms; the assertion passed. Real approval is required for the non-loopback fixture domain, whose URL is absent from the prompt. Actual ApprovalCard Allow once sends normal HttpTransport run.decide. No principal, grant, selector authority or approval decision is fabricated.

Operations come from actual authenticated worker health; hosted-browser-target advertisement is asserted. The first attempt exposed missing server interactive allowlisting. Coordinator fixed that route policy; subsequent normal HttpTransport target requests use the existing authenticated dispatch without fallback.

## Passed checks

- Actual BrowserSitePreview click → enrolled RootStore → real resolve-run → actual SidePanel override: shoot-full.mjs exited0; full-panel.png inspected. The fixture supplies only the shell's enrolled connection descriptor using real health/transport. Remote project/chat/run/place snapshots and target authorization are real. FixtureTransport supplies the unrelated primary shell only.
- Same target across hide/show and real registered-worktree switch: tab0611A7101970B4D2FFF22A4A5262E0CD, sessioncbc28491-1290-44c5-b809-e88c8459b9d4. Other chat workspacewks_01MAWF5PTNBS2V0N9AKCERQKTD cleared the original image; returning the original main-folder chat restored that session. Original run finishes normally and retained presentation stays visible.
- Actual manual open/select endpoints → normal worker run → attachSelected with real approval: shoot.mjs adopt exited0. Final manual tab5A25C4DD044091733A8D4C7A6D729B88 retained its original /manual?keep=1 and survived hide/show without HTTP open/close. adopt.png saved. Earlier approval-runner failures were fixture-global DOM lookup during Vite reload; surface-scoped lookup fixed them.
- After hidden Electron exited, viewer and HttpTransport interactive sockets were disposed. Actual backend POST /v1/session/revoke returned200; the still-active adopted execution lifetime push-aborted within3s with no active worker request/viewer. Safe result: {executionWasActive:true,lifetimeAborted:true}. This case checks execution invalidation, not a subsequent tool call.
- hostile.ts exited0: separately issued/approved same-user client503, wrong registered-worktree place503, wrong tab503; denied replies contained no target. Original client still resolved200 with identical target metadata. CDP dispatch counts were not instrumented. Different physical device/non-owner relay coverage belongs to CLO-1031 evidence, not this fixture.
- scoped-takeover.test.ts: 1 pass,17 assertions, exit0,3.15s. Real worker scoped open/select/adoption; completed actual screenshot pixels held; authenticated existing manual HTTP click preserves the original form; released held agent tool refuses. Resolve-run retains same tab/session/URL and authorized frame remains readable. Explicit close makes resolve-run refuse.

Takeover uses legacy HTTP manual admission and shared input primitive, not revisioned WebSocket control. Bun-only HttpTransport WebSocket attempts failed initial handshake; actual hidden Electron WebSocket viewer passed. Modern pointer/revision guard regressions remain separate source-owner evidence.

## Reproduction and cleanup

Container/image/network/sandbox setup is in visual-report.md. Final fresh relay.test.ts --timeout600000 setup exited0 on orderly shutdown:10 assertions,462.37s fixture lifetime (not a UI-test count). Own Vite5889/loopback relay5891, existing non-root Chromium image, namespace seccomp/no-new-privileges, read-only repository mount and own Docker network. No external page, Docker1/2, live app/device or user window focus.

From repository root: bun .briefback/clo-281-browser-automation/remote-next/clo-1028-fixture/shoot-full.mjs and shoot.mjs adopt. Inside the same container: bun /repo/.briefback/clo-281-browser-automation/remote-next/clo-1028-fixture/hostile.ts; bun test /repo/.briefback/clo-281-browser-automation/remote-next/clo-1028-fixture/scoped-takeover.test.ts --timeout60000.

Own container/network removed; exact Vite process exited130. Ephemeral connection/control files deleted; credentials never printed or checked in. No commits/PRs. Performance, cross-device Desktop, native regressions and production hybrid negotiation are outside this proof. Core types/lint/focused checks/review belong to coordinating source owners; fixture builds check syntax only.

## Final actual-provider input extension

Only scoped-takeover.test.ts changed: its normal computer_js call now attaches the selected real scoped tab, observes, clicks input at[50,20], sends End, inserts Unicode ` 世界🙂`, sends Backspace and inserts `!`. The subsequent actual manual click report must equal `Keep this form 世界!`, so the preserved form assertion covers those agent actions before the held screenshot/takeover.

Reran only that fixture in fresh `clo1028-scoped-input-final`, using the same image/sandbox/read-only mount flags and `--network none`, no ports: `bun test /repo/.briefback/clo-281-browser-automation/remote-next/clo-1028-fixture/scoped-takeover.test.ts --timeout 60000`. Result:1 passed,17 assertions,exit0,3.24s. The `--rm` container was removed; no Vite/network/host credential files were created. The evidence hash row for this fixture is updated; prior full-surface/normal-approval evidence remains unchanged.
