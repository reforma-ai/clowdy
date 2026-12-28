# CLO-1016 isolated hosted stream adapter

Implementation remains uncommitted in the coordinating checkout, branch `kachurun/devices`. No shared registry, composition, capture, UI, live device, deployment, or HTTP compatibility file was edited. CLO-1016 is linked to working chat `cht_01MAW1TGKWC9CHD3EHWPY0C0BR`.

## Delivered files

- `packages/protocol/src/hostedBrowserStream.ts`: browser-safe version 1 binary packet codec and validated client/server text messages
- `packages/protocol/src/hostedBrowserStream.test.ts`: six wire contract tests
- `apps/daemon/src/backend/worker/hostedBrowserStream.ts`: owner/project/settings admission and subscription bridge
- `apps/daemon/src/backend/worker/hostedBrowserStream.test.ts`: ten disposable bridge/admission tests

The packet is one WebSocket binary message: HBS magic, version byte, big-endian uint32 JSON metadata length, UTF-8 metadata, encoded JPEG bytes. Bounds: 16 KiB metadata, 1 MiB image, 8 KiB text. Frame metadata includes sequence, revision (including zero), format, URL, controls, and CSS crop. The decoder returns null on invalid packets; encoders throw generic RangeError. No page data or secret-bearing errors are logged.

Client text messages are `{type:'ack',version:1,sequence}` and `{type:'control',version:1,id,revision,action}`. Actions use the original hosted request validation excluding frame and close; their sessionId must match the attached tab. IDs strictly increase. Pointer revisions must match the last acknowledged/displayed frame, then capture performs its current-revision check and CSS crop mapping. Controls are serialized independently of acknowledgements, at most 16 pending. Expected conflict/invalid controls return control-result and leave the tab attached. Frame reads wait for acknowledgement of the exact sequence, with a 15 second deadline only while a frame is outstanding. A static page waiting on next has no acknowledgement deadline. close detaches capture rather than closing the tab. Relay abort discards queued output and cancels input immediately.

## Coordinator integration hooks (not applied)

1. The coordinator exported `@clowdy/protocol/hostedBrowserStream`, updated the adapter to use it and reran all 16 focused tests. It exports the `clowdy.hosted-browser-stream.v1` subprotocol.
2. Add a distinct owner-only `hosted-browser-stream` operation to `backendWorkspace.ts`, with the same explicit version/since/capability mechanism CLO-1011 establishes. Keep native TCP browser-tunnel distinct. Suggested route: GET `/v1/projects/:projectId/browser-preview/stream?sessionId=<uuid>&version=1`, socket transport, bytes body, bounded small upload messages. Parse/validate session and exact version before calling the adapter. An unsupported negotiated capability/version is an HTTP unsupported result before attach; malformed packets after negotiation are stream errors, never grounds for silent fallback.
3. In createWorkerTunnelHandler, after its existing actorContextOf and ownerOnly checks, require ReadableStream input, parse the project/session route, and call `openHostedBrowserStream(services, actorContext, projectId, sessionId, body, init.signal)`. Return/translate CommandError with the existing failure response convention. The adapter does not launch a tab; HTTP open must already have succeeded in exactly this actor/project/worker scope. Capture remains at its default everyNthFrame=1.
4. Add the mode to the existing TunnelSocketBridge and machine upgrade handling, using existing tunnelFrame/tunnelFrames, WebSocket drain/backpressure and relay credit. Accept only bounded text input in this mode. Keep the same enrolled-machine, owner, project, settings, generation, and epoch authorization path; pass its cancellation signal through unchanged. Do not create a second authority map. The response uses no-store. Relay abort must be triggered on socket close, stale generation, revoked permission, worker stop, and replacement.
5. CLO-1017 uses the codec, acknowledges only a received/rendered frame, sends the displayed revision for input, and uses compatible old HTTP polling only when capability/version negotiation is unsupported. Invalid packets, timeouts, and unavailable streams are failures on an established stream, not unsupported. Server text is control-result (id and status) or end (invalid/timeout/unavailable); no raw page errors are reflected. Explicit tab close stays on HTTP.

## Evidence and limits

Self-reviewed; independent integration review remains with the coordinator. Closest existing tests are protocol browserTunnel tests and daemon hosted-browser-stream tests; they cover distinct native TCP/capture contracts, so hosted wire/adapter tests are new files at their owned seams.

- `cd apps/daemon && bun test ./src/backend/worker/hostedBrowserStream.test.ts --timeout 20000`: exit 0, 10 passed. Uses real HostedBrowserStream with a synthetic capture source and disposable daemon admission fixture, no Chromium or live devices
- `cd packages/protocol && bun run test src/hostedBrowserStream.test.ts`: exit 0, 6 passed
- `cd packages/protocol && bun run typecheck`: exit 0
- Biome check of the four delivered source/test files: exit 0
- Daemon typecheck: outside-scope `test/backend-browser-tunnel.test.ts` uses nonexistent Harness.info; final status recorded on task

Not verified: actual relay registration/negotiation/revocation integration, real Chromium through relay, UI decode/render acknowledgement, caller fallback, deployed cloud, full test suite. No claim that the full CLO-1016 end-to-end goal is complete until these hooks are integrated.

Tested file SHA-256:

```text
a3cf5ca65ce37945d14e09f282148ec11406143aee2f10b641251029cd6d8d0f worker/hostedBrowserStream.ts
5c056b54709e0d241da06f2c6d5e1bcd7ef7b67bbcb50d6ffca5c8cf8c8fda7b worker/hostedBrowserStream.test.ts
24d6fe7982374ec84bc5cf70b4ae437ab973bfd875c10f75106e258c15357bd5 protocol/hostedBrowserStream.ts
76952da5c7d5886ecb67705a11a8f2e6c052b16a08385d1ad810b19593f0ae6c protocol/hostedBrowserStream.test.ts
```
