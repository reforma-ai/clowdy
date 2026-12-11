# Routed chat binary uploads

Backend and worker implementation for follow-up messages. Desktop integration and the final combined review are coordinated by the parent thread. No live host, Electron, restart, full suite, commit or PR was used for this work.

## Contract

A worker advertises the new finite `chat.send.uploads` operation. The existing inline `chat.send` contract and its 40 KiB limit remain unchanged. A backend refuses new uploads and upload-backed commands when the selected machine has not advertised the new operation.

All HTTP requests use the existing backend bearer and `x-clowdy-backend-protocol: 1` header.

- `POST /v1/spaces/:space/chats/:chat/uploads?name=<encoded filename>` accepts a raw binary body, a positive decimal `Content-Length` and optional `Content-Type`. It returns `{id,name,mediaType,size,sha256,expiresAt}`. The backend sanitizes the filename using the native attachment helper and computes the lowercase SHA-256 itself.
- `GET /v1/spaces/:space/chats/:chat/uploads/:id` returns that metadata to its original uploader while current chat and machine access holds.
- `DELETE` on the same path removes an unclaimed upload. A claimed upload returns a conflict.
- Existing `POST /v1/spaces/:space/chats/:chat/messages` accepts `{commandId,text,mode?,uploadIds:[id]}`. `text: ''` is valid with uploads. `uploadIds` and inline `attachments` are mutually exclusive.
- Worker-only `GET` and `HEAD /v1/worker/chat-uploads/:id?requestId=<machine envelope id>` require the exact authenticated membership, canonical chat/machine/Space, original actor and one claimed machine request. `HEAD` performs the same checks and returns metadata headers without bytes.

Durable machine payloads contain `{text,mode,uploads:[{id,name,mediaType,size,sha256}]}`. They contain no attachment bytes or base64. One upload can be claimed by one command. A retry with the same command ID and exact payload returns the existing receipt, including after terminal byte cleanup; a different command cannot claim those uploads again.

Initial chat creation remains unchanged. The canonical worker chat link does not exist during provisioning, so this slice exposes uploads only for an already ready backend chat.

## Authority and bounds

Upload authority matches ordinary scoped chat sending: active actor, readable canonical backend chat, writable Space, current machine use and Space grants. It does not confer filesystem access or require a full-workspace grant. Upload creation and every streaming chunk reauthenticate the bearer and canonical binding after asynchronous reads. Message claims are made atomically with the command and request. Worker downloads and final HEAD reauthorize the original command actor's current membership, visibility and machine grants, as well as the current worker credential. Revocation prevents a staged file batch from being sent.

The worker stages through the native `AttachmentService.upload`, checks exact size and SHA-256, validates its captured membership and exact worker chat link throughout, then HEAD-checks every reference after staging and immediately before native send. It uses the machine request ID to derive a stable native send receipt. Failed staging or send cleans unclaimed native attachments; claimed files survive an ambiguous receipt.

Limits match native attachments: 25 MiB per file, 10 files and 100 MiB per message. Storage reserves quota before consuming bytes: 512 MiB/128 uploads globally; 100 MiB/16 uploads per author; 8 writers globally/2 per author. Upload requests are rate limited per peer and actor. At most 16 worker streams are open, with 64 KiB backend read chunks. No upload accumulates a complete file in backend memory.

Each writer and reader has a 60-second deadline. Ready uploads expire after one hour. Claimed uploads remain bound to the request deadline, with at most five minutes of cleanup grace; an expired request cannot download. A minute sweep removes expired, interrupted and terminal-request files, and orphan upload folders on startup/next sweep. Backend stop aborts writers, closes readers and awaits writer cleanup. Private temporary directories and fixed server-generated filenames prevent caller-selected disk paths. No redirect or arbitrary fetch destination is accepted.

## Focused checks

`bun test apps/daemon/test/backend-chat-uploads.test.ts --timeout 20000`: 4 passed, 66 assertions.

The disposable backend fixture covers an 80 KiB upload, exact worker bytes, metadata-only durable payload, accepted-state GET/HEAD, same-command idempotence after terminal cleanup, one-use refusal, wrong request and worker/client authority, scoped sending, private chat and uploader isolation, machine grant revocation, old-worker refusal before queueing, interrupted/revoked streams, expiry, deletion and storage count/file bounds.

Worker fixture: `apps/daemon/test/backend-worker-chat-uploads.test.ts`, owned by the worker agent. Its focused checks cover native staging and send, invalid references, size/hash mismatch, final HEAD denial, mapping change, redirects, cleanup and duplicate receipt behavior. The parent records the combined result after review.

Scoped Biome passed for changed backend/protocol files. Daemon typecheck was run to a captured log; existing browser-Electron and desktop ambient errors remain. Final changed-file diagnostics and combined verification are recorded below after review.

## Remaining limits

First-message uploads are deferred until provisioning can establish the same canonical authority before accepting bytes. Upload resume/chunk retry is not exposed; an interrupted upload is discarded and must be uploaded again. Byte storage cleanup is bounded and eventual, without a worker ACK endpoint. No backend attachment browser or general file API is exposed.

## Combined review and verification

Reviewed on base `c2c2af7a7` with the upload source/test changes uncommitted. The combined disposable gate was:

```sh
# apps/daemon
bun test ./test/backend-chat-uploads.test.ts ./test/backend-worker-chat-uploads.test.ts ./test/backend-chats.test.ts ./test/backend-worker-routes.test.ts --timeout 20000
```

Result: exit 0, **33 tests / 451 assertions**. This includes both new upload fixtures and existing routed message/worker compatibility behavior. One existing routed Git test emitted a closed-database teardown diagnostic; no assertion failed. No Git or teardown code was changed for this upload review.

Critical review traced upload acceptance, durable reference claim, accepted-worker download, final HEAD authorization, native attachment staging, stable send receipt and terminal cleanup. It fixed a case-sensitive bearer extraction during post-body JSON reauthentication: HTTP authentication schemes are case-insensitive, and a lowercase `bearer` must receive the same current-credential check. The backend upload fixture now uses lowercase bearer headers; its focused rerun passed **4 tests / 66 assertions**, exit 0. No other confirmed in-scope defect remained.

Scoped Biome passed all 11 changed source/test files, exit 0; after the small review fix its two touched files passed again. `git diff --check` passed. Protocol `bun run typecheck` passed, exit 0. Existing worker/backend daemon typecheck evidence reports no changed-path diagnostics and only the known Electron/desktop ambient baseline; the full daemon typecheck was not repeated during review.

Desktop can integrate the follow-up upload contract above. First-message upload remains unavailable until a canonical ready chat exists. No desktop code, live remote/host, Electron, startup, full suite, staging, commit or PR was used.

At final evidence capture the shared checkout HEAD was `3d75c137b7178c8edf99d7ef4136b95763f59014`; the upload paths remained uncommitted. `c2c2af7a7` above identifies the implementation's starting base, not a claim that concurrent integration stopped during the checks.
