# CLO-1028 origin-client and retained-session trust

Research snapshot: 2026-12-27, following CLO-1027 runtime d26c24bbe. No production provider enablement is justified by the current origin-client evidence.

## Actual identity path

`backend/workspace/authorization.ts:49` authenticates the client token, resolves credential ID, authorizes the machine and computes `clientIdentity`. That identity is `browser:<browser-session-id>` or `desktop:<credential-id>` (`backend/clientTrust.ts:59`). It is already the backend's trusted-client identity; a viewer-supplied identifier or user ID is not equivalent. Authorization currently returns only `desktopClient` plus workspace epochs, discarding the identity itself.

`backend/workspace/requestProxy.ts:319` forwards only userId, owner and spaceIds. `backend/worker/workspace.ts:35,63` defines/parses the same three-field TunnelActor. `backend/worker/tunnel.ts:35` mints the private authenticated worker proof, preserving owner principal and enrollment generation but no origin-client identity. `actor.ts` and `browser/hostedExecution.ts` consequently cannot distinguish two authorized clients of the same owner. Manual `HostedBrowser` scope keys currently include backend, machine, owner user, project and session, but neither exact registered place nor originating client.

The optional first forwarding slice can carry backend-derived origin client identity and captured authorization epochs through this existing actor path. These are evidence of the request boundary, not an enduring authorization grant.

## Missing live authority

`TunnelRequestProxy` retains the original token, peer and epochs only in PendingRequest. `validateTunnelContext` checks the credential, controller/client-trust epochs and live worker peer. `requestProxy.ts:432` sweeps active requests, and `finish` removes them when the HTTP operation ends. WorkerStore membership/link subscriptions do not observe backend client-trust revocation once that request is gone. An immutable forwarded client ID/epoch does not repair this gap.

A valid independent authority mechanism would need backend-held state tied to the original authenticated client/credential, owner, machine and worker peer. A peer-bound opaque handle could reference it without forwarding user tokens to the worker. It must validate current backend authorization on use and before publication, push revocation independently of viewer/HTTP lifetime, expire on route loss/re-pair, and never silently replace its binding. This is a new trust-protocol prerequisite requiring coordinating approval; it is not implemented here. An active viewer socket cannot stand in for that authority because the accepted run survives viewer detachment.

## Proposed negotiated target contract

Align names with the UI proposal: `hostedBrowserTargets` / `hosted-browser-targets`. Metadata-only `resolveHostedRunTarget(projectId,{runId,tabId,place})` returns the exact authorized hosted session and refuses stale or missing bindings, without navigation or replacement. `setHostedBrowserSelection(projectId,{place,sessionId,tabId})` returns a server-issued selection generation; no request body contains actor, origin-client identity or enrollment authority.

Negotiated manual creation must supply a PlaceRef and bind the authenticated client, principal, enrollment, project, resolved folder/workspace and actual path when a fresh session is reserved, before launching. An existing legacy unscoped session cannot be retroactively claimed. Selection resolves only already-bound sessions, and requires exact tab identity. All legacy HTTP and stream access to bound sessions must also enforce that scope, otherwise another client could bypass the new selection endpoint through the old transport.

Selecting another tab or clearing selection rotates the selected reference for future attachment only. An already admitted grant is tied to its captured target. Hiding/detaching the viewer does not rotate authority or close the session. Manual takeover ends the agent grant before input while preserving the page and form. Explicit close and actual authority revocation invalidate the target and pending output.

## Run completion and presentation lifetime

Current `HostedBrowser.createAgent` attaches a lifetime listener that calls dispose/retire. `hostedRuntime.ts` passes execution.lifetime; `HostedExecutions` aborts it on terminal run status. Consequently a created tab currently dies with its run. Existing manual release is different: attachAgent.release leaves the tab open and `#touch` supplies the existing 60-second idle retention; a reading viewer keeps it active.

Keep these lifetimes distinct in the next implementation:

- Execution lifetime owns agent admission, pending commands and result delivery
- A session/presentation authority owns the authorized tab independently of the execution and of a short HTTP request
- Run completion releases agent control but leaves an authorized visible session available under that client's exact place; hidden sessions follow the established idle policy
- Takeover preserves the target and form; only unsafe input cleanup, explicit close or real session-authority revocation retires it

This requires an explicit create/attachment option or session-management owner separate from execution cancellation. It must not be implemented by simply ignoring execution cancellation or assigning an immortal LOCAL_OWNER_ACTOR.

## Required proof before enablement

Use the real authenticated relay path to test different clients of one owner, wrong client/place/session, unscoped-session rejection, active grant survival across passive detach/deselect, grant release with retained form on run completion/takeover, client revocation with no viewer/request present, same-ID re-pair and route loss. Existing enrollment-only CLO-1027 tests do not establish client authority. No new production provider, selector grant or synthetic client proof is enabled by this research.
