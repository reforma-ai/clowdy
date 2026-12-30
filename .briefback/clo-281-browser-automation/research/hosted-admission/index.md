# CLO-1020 production hosted admission research

Read-only inventory at HEAD09b1ba49d4ca6dec14f0bc650a746feb4dcc19ad, 2026-12-27. Only this findings note was written. Apps/packages and existing fixtures were not changed; no tests, containers, live apps/devices or network probes were run. Existing fixture evidence below is historical, not a new pass. CLO-1026 and benchmark work were left alone. CLO-1020 remains In progress.

## Main finding

Hosted observe, bounded click, focused text/editing keys and viewport screenshot already execute after explicit grant. Production admission is missing: searching attachAgent call sites finds its definition and only calls in test/hosted-agent-real.ts. Neither the ordinary run nor the panel currently binds an approved run to a selected hosted tab. Site approval and browser runtime/tab selection are distinct concerns.

## Ordinary run and approval path

- daemon.ts211 constructs BrowserBroker with the real Store. Its RunDriver tools callback(245–267) passes that broker through toolsFor
- runs/tools.ts46,151–193 selects computer_js via browserTools for chat runs, with readBrowserEnabled and delegation filtering. ToolDeps in runs/tool-kit.ts24 has BrowserBroker but no HostedBrowser or authorized hosted selection dependency
- runs/browser-tools.ts22–47 creates one per-run BrowserRepl, supplies trusted run/chat IDs and RunService.approveSite, and invokes persistent execute. Agent arguments are title/code, not session/grant/device selectors. History and result images use the existing wrapper
- browser/repl.ts655 onward gates browser actions on the setting, first checks a selectedAttachedOpening, approves its URL and only then publishApproved consumes the staged opening. Existing probes re-approve actual top origin; normal broker.action validates ownership. No attached opening means the normal open/attach/resume path reaches broker.open
- broker.ts340–348 currently selects only the globally registered Desktop for ordinary open. openAttached352–369 is the separate explicit admission door into the same lease/action/reply machinery. It checks active run/chat/project with Store; selectedAttachedOpening373–384 refuses ambiguous/inactive or non-opening state. Global Desktop registration is not a runtime chooser
- Desktop main/index.ts977–997 resolves the chat's native BrowserViews, opens the pane for the active chat via browserControlRequested, and keeps the original lease/view thereafter. BrowserControl is the authenticated Desktop action channel; it is not the hosted viewer stream. Preserve it for ordinary native use; routed remote-native access remains CLO-936

RunService.approveSite(service.ts411–475) is the existing visible site approval path. It may return without a prompt for browserSiteAccess=allow, full permission policy, enabled visual review, prior chat-origin grant, localhost/loopback or an origin explicitly mentioned in the chat's own user message. Otherwise askApproval emits Use this site with site-origin subject and allow_once/allow_always/reject. allow_always grants that chat/origin in memory; it is not a device/session selector. Existing browser-site-approval.test.ts verifies site and redirect approval behavior. A future admission flow should reuse this policy, not promise a prompt on every access or equate an origin permission with choosing an arbitrary manual session.

## Device, place and viewer identity

The run already executes on a particular daemon. BrowserBroker/HostedBrowser are services of that daemon; a client panel's choice does not route agent execution. DeviceBrowserPage.tsx25–84 selects network-routed native tabs when a route is available and otherwise the hosted page when shown, retaining failure instead of falling back after loss. This is manual presentation, not an approved agent runtime selection. A remote-native panel must not implicitly grant remote Desktop control or silently substitute that native tab for a same-device hosted target.

Hosted sessions are keyed by hosted.ts#key: workerScope backend/machine, backend/user, project and session UUID. There is no run/chat/place ownership field in that key. attachAgent1177 requires an exact existing session and allows one agent per preview; broker validates run/chat/project, but that does not by itself prove the selected session belongs to the run's chosen place or actor. A trusted production caller must enforce that relationship and machine-owner authority before calling it.

Existing manual HTTP/stream entry points provide the authorization model to reuse: http/routes.ts OWNER_ONLY_ROUTES152–157 and browser-preview handler528; protocol/backendWorkspace.ts526–545 marks hosted-browser and hosted-browser-stream ownerOnly; worker/hostedBrowserStream.ts31–48 checks machine owner, project access/existence, browser setting and session UUID. The class attachAgent does not itself reproduce all those route/caller checks. Do not expose it as an arbitrary tool call or manufacture LOCAL_OWNER_ACTOR for a backend-origin run without owner validation.

HostedBrowserPage/createViewer generates a session UUID on construction. createHostedStreamViewer separately generates or restores a UUID from a client-local WeakMap, keyed by transport/project/place/generation; it is not a run→tab registry. HostedBrowserPage.tsx136–150 resets scope on transport/generation/project/folder/workspace changes. No existing API tells it which granted run session to show. The viewer must receive the same authorized binding, rather than generating a new UUID or guessing by URL.

## Lifetime and failure behavior already available

- No existing session: attachAgent refuses; only manual request(open) creates one. It does not select the newest/only-by-URL tab or create a replacement
- One preview can have one agent; the broker prevents another connection for the same owner/run. Missing or ambiguous attachment refuses, not fallback
- Daemon idle lifetime is60s when unowned/unread; active agent prevents idle retirement. Closing tab/session retires it, aborts lifetime and ends its grant; capacity is3 previews
- Stream subscribe/abort or replacement affects stream presentation; the granted tab can survive. A new viewer replaces the previous stream without replacing the target
- Stream viewer detach() retains identity for60s client-side and drops queued input; close() sends HTTP close. Legacy createViewer cleanup also explicitly closes. Thus hiding/detaching and explicit close must remain distinct. Panel hide is not universally a non-closing operation today
- Retained viewer state is client-local/transport-bound, not durable server discovery. After expiration/daemon restart/route-generation change, refuse the stale binding; do not replay input or attach to an unrelated page
- Valid manual navigation/pointer/keyboard input revokes the agent before forwarding; stale revision refuses before takeover. Unsafe acknowledgments retire the original target
- Broker attached-run marker plus REPL attachedTarget prevent silent Desktop fallback. There is a legacy expired-lease goto→open recovery attempt after URL approval(repl.ts1087–1101), but public broker.open346 rejects the attached marker. Manual release does not remove that marker; closeRun700 removes it for run cleanup. This is a preserved boundary, not a demonstrated current fallback defect

## Smallest production integration shape (proposal, not implementation)

1. Establish an explicit, trusted run→runtime/target binding on the run's daemon. Validate actor/machine scope, run/chat owner and active state, project, folder/workspace/place and selection generation. Keep native behavior when native is the explicit/default intended runtime; never infer agent authority from panel fallback
2. Inject a narrow resolver into the existing browser tool/REPL path, triggered on the first embedded-browser action (not native-only computer calls). Its input is trusted run context; no agent session/grant selector. It resolves one authorized target or refuses. Existing busy/serialized action handling can guard admission
3. Call attachAgent and let current selectedAttachedOpening adoption perform origin approval/staged consumption. Record runtime intent before attempted admission so a failed/expired hosted choice cannot become a native fallback on a later call
4. Provide the panel an authorized descriptor for that same binding: daemon/device identity, project/place/generation, hosted session and run relationship. Reuse the existing viewer stream, frame admission and manual takeover. Server authorization remains mandatory; UUID knowledge is not authority
5. Preserve tab/session ownership across viewer detach; close only on explicit tab close, grant policy or expiry. Do not let legacy cleanup close a run-owned target merely because its pane unmounted

Service composition currently builds RunDriver before HostedBrowser(daemon.ts245 versus316), so any resolver needs deliberate dependency composition/lazy service wiring. No such dependency exists now. Avoid rewriting global broker.connect or using the panel's latest transport as server authority.

## Product decisions worth settling

The blocking choice is target policy for an ordinary first browser open: create a run-owned hosted tab, or adopt a specifically selected existing manual tab. Recommendation: normal URL open creates a run-owned tab; manual-tab adoption remains explicit, never choose by matching origin/URL or most-recent project preview. This prevents surprising reuse of signed-in/manual state and gives a reliable run/place identity. It is a recommendation, not authorization to implement a new profile/storage model.

Also settle how the user sees a run-owned hosted tab when the panel currently shows a routed native tab, and whether explicit close ends only that run's tab or also releases its agent. These are presentation/ownership decisions. No decision is needed to keep current origin policy, top-only scope limitations, mandatory takeover and no cross-runtime fallback. A new permission dialog is not presumed; target selection and the existing site approval can remain separate within the eventual product flow.

## Open/navigation map (next bounded action, no implementation)

Existing BrowserAction defines open and navigate(URL or history); REPL goto validates HTTP(S) and approves the requested origin before dispatch. Returned tab identity and resulting URL are checked/approved before staged publication, including redirects(repl.ts1043–1171). The probe on subsequent reads exposes current top origin; content does not precede that approval. Native browserNavigation.ts already waits for load/history with cancellation/destruction cleanup.

Hosted attachment currently acknowledges open only when the URL already equals its existing tab and does not advertise navigate. Its manual navigate/traverse/reload send CDP commands without waiting for committed destination; using manual act for agent navigation would revoke its grant. Smallest future action: URL-only navigate on the already granted target, preserving lease/root session, with bounded load/loader correlation, no replacement page. Return actual committed URL/tab metadata only, invalidate old probes and let the REPL approve redirected origin before observation/pixels. Revoke/cancel/timeout suppress late metadata and data. about:blank cannot be admitted as a readable site through the current origin gate, so a run-owned creation flow must arrange authorized navigation/readiness before exposing the opening.

Current redirect policy fences content disclosure after loading a redirect, not every outbound request. Blocking unapproved redirect network access is a separate policy change. Newtab/history/blank flows need not be added to a first URL-navigation slice. Preserve the public broker marker guard through any expired-lease recovery; never enable implicit Desktop recreation.

## Integration proof to build after the decision

Use apps/daemon/test/hosted-agent-real.ts for real sandboxed Chromium and the existing granted same-tab observe/click/type/screenshot/takeover sequence. It currently calls attachAgent directly, uses a custom approval callback and a broker without Store, and therefore proves runtime operations, not ordinary run admission or visible RunService approval.

Combine that browser leg with startHarness/ScriptEngine in test/helpers.ts, the actual toolsFor→computer_js wrapper, real Store-backed broker/run owner, and browser-site-approval.test.ts's pending approval/RunService.decide harness. Force ask policy (visual review off, permission below full, site access ask), use an origin absent from user text and not localhost/127.x (a disposable container host alias can resolve a test hostname). Otherwise a loopback fixture legitimately bypasses visible approval and is not evidence of a question being shown. Assert no content/pixels/pointer/text dispatch before approval, reject/cancel isolation, real successful actions after allow_once, staged history privacy, wrong owner/project/place/device rejection, ambiguous/stale/missing target refusal, manual takeover ending grant, no late result/replay or fallback.

For actual viewer identity, extend a fresh copy/new fixture based on [archived keyboard relay fixture](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/keyboard-relay/relay.test.ts) and its backend-workspace-fixture.ts enrolled client/worker setup, not its live ports or files. It already renders actual HostedBrowserPage/HttpTransport over the authenticated relay with Chromium. Verify the descriptor makes it subscribe to the run's exact session, viewer hide/detach retains target, close/expiry ends it, switching place/device cannot borrow it. Current fixture does not run an ordinary browser tool; add the real run/admission leg after design settles. Do not use the performance benchmark fixture for correctness proof.

## Source evidence snapshot

SHA-256 captured at research completion for the main inspected boundaries (concurrent unrelated work may exist; hashes identify file content, not a full tested environment):

```text
2801885c038a2cdbc3bb5543deaaf762c1a9184ed2cacad5033364c78fb433fa  apps/daemon/src/runs/tools.ts
2a00736b6f196571b684f4fe3301efc050cd04fb64948f312c928c1d199dc6e8  apps/daemon/src/runs/browser-tools.ts
ff48fc059de8d42630a8b7d40dfb251c5fd297ed098cc4a80c772a8c4f7c3b65  apps/daemon/src/runs/service.ts
148553058bb1a881fef3eeb297ddd023f3fd9c180182ae39265775d7bf6e2b75  apps/daemon/src/browser/repl.ts
d82ffce9e8be8372ef0501313d31b7af969cb96c0147600915efa9df25e99bd5  apps/daemon/src/browser/broker.ts
2f10518777e08d4193bdd6a2a1fea4d97504e9b60d980706e2b20bd18c69838a  apps/daemon/src/browser/hosted.ts
5c1c09fff1b36068f0d1f374b3725cde3c8ae06aec2964dd6cde1154c3e50059  packages/app/src/features/browser/hostedStreamViewer.ts
64dcad66d5a22c4a50a5b9ae6196322db5e69dc6defa8d196056f6b86e15e4e7  packages/app/src/features/browser/HostedBrowserPage.tsx
```
