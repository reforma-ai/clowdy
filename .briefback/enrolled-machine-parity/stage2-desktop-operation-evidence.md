# Desktop workspace operation compatibility

`CLO-759`, 2026-12-11. Base revision `1d07eb8b8d8201074c93f16bdf2197cd3c53972f`, shared `clowdy/dev` checkout. This assignment changes only `apps/desktop/src/main/backends/workspaceConnection.ts`, its existing `.test.ts`, and this evidence file. Concurrent backend/protocol read expansion belongs to the backend thread; existing plan and evidence were left unchanged.

## Behavior

The adapter now derives request body kind from `backendWorkspaceBody(operation)`: none, raw bytes, or JSON. It applies `MAX_BACKEND_WORKSPACE_WRITE_BYTES` to raw file writes, `MAX_BACKEND_WORKSPACE_JSON_BYTES` to JSON file operations, and zero to bodyless routes. A declared oversized content length gets 413 before an upstream request starts. A streaming Transform counts actual bytes, refuses an oversized chunk before forwarding it and aborts the upstream exchange. Uploads remain streamed with backpressure; no whole-file buffer was added.

For admitted body-carrying operations, main constructs the canonical Content-Type: application/json or application/octet-stream. It does not forward arbitrary caller header values. JSON schema validation/canonical serialization remains the backend/worker responsibility through the shared parser. The desktop still requires a classified live route and the operation in the session's advertised subset. No destination or terminal/command route was added.

Response-start timeout is `backendWorkspaceDeadlineMs(operation) + 10_000`, leaving five seconds beyond the backend's own worker deadline plus five-second response allowance. Finite response inactivity timeout is `max(60_000, response-start timeout + 5000)`: currently 60 seconds for ordinary operations and 90 seconds for slow operations. SSE has no response-body inactivity timeout. Cancellation, session lease expiry, disposal and stream bounds remain in place. A slow operation still requires successful lease renewal; no session lifetime exception was introduced.

Native status/body, the allowlisted response headers, file version exposure, conditional PUT headers and native permission error revalidation retain their existing behavior.

## Verification

Extended the existing adapter fixture/suite rather than creating another suite. Added ordinary POST forwarding with canonical content type and native 201, admitted/denied operations from a mixed session subset, JSON bodies exactly at and one byte over 1 MiB, chunked upload size enforcement without Content-Length, a real 16-second delayed search response (beyond the old 15-second cutoff), and prompt caller cancellation while search is waiting. Existing PUT/version conflicts, SSE resume/cancel, access removal, capability subset and lifecycle coverage also ran.

First run: all 86 assertions/tests completed, but exit 1 from an unhandled fixture request abort during chunked-limit rejection. The fixture's async body reader now handles that expected abort; the adapter did not need a change for it. Independent read-only review found the same fixture issue and no production defect. Final checks after correction:

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceConnection.test.ts src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts` — exit 0, 3 files and 86 tests passed, 17.05 seconds
- From `apps/desktop`: `bun run typecheck` — exit 0, including scripts
- From root: `bunx biome check apps/desktop/src/main/backends/workspaceConnection.ts apps/desktop/src/main/backends/workspaceConnection.test.ts` — exit 0, no fixes
- From root: `git diff --check` — exit 0

Tested SHA-256:

- `workspaceConnection.ts`: `c647088b18562b14a33a1357fbea05b9d49a4da32ab1817fab576be946129eb8`
- `workspaceConnection.test.ts`: `53168893073dca7f362ce8df0007ca01ef41e0ef502b027a71eb09e902bbdda3`
- Concurrent shared `packages/protocol/src/backendWorkspace.ts`: `b3f96f5f5329dad559e44b5e16e8fbe2213c178ea6a74e1bb1343b1fed8b0575`

No baseline failures remained in the requested scoped checks. They ran against the current uncommitted protocol expansion, not only the base commit. Later changes to that shared policy may require another desktop check.

## Gaps

No real backend/worker integration run from this desktop adapter, full 75-second slow deadline or 90-second inactivity boundary, packaged platform, real browser CORS, or live host was tested here. The disposable backend fixture accepts JSON after decoding it; real schema rejection is covered by the backend/protocol suites owned by the other thread. JSON tests exercise the cap; raw PUT's unchanged 8 MiB boundary was not newly exercised. Stage 3 renderer/selection integration remains separate. No full suite, restart, commit, PR, task-status change or backend/protocol edit.
