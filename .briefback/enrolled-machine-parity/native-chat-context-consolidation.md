# Native chat context consolidation

Small implementation step toward one native daemon API/transport selected per chat. No renderer, wire contract, operation list or native service policy changed.

## Implemented common seam

`apps/daemon/src/backend/worker/workspaceContext.ts` now owns current receiving membership validation, canonical backend-chat binding, expectedPlace equality, native Project/Place resolution, pinned-binding checks and the native queued admission callback. It returns either explicit unavailable binding state or a ready context. It cannot authenticate a backend actor or admit a route: existing backend session/chat authorization and finite route policy remain prerequisites.

Existing `gitReads.ts`, `gitActions.ts`, `gitViewed.ts` and `servers.ts` now use that same context. Native reads retain their finite route classification and buffer/recheck response behavior. Mutations still invoke admission from inside each native service's existing serialized boundary; the common callback checks before/after backend admission and returns the same synchronous final validator. Viewed scope reads remain before admission, with no asynchronous gap after final validation and its transaction. Managed servers retain post-result mapping checks and started-operation semantics. No generic caller target or alternate credential route is introduced.

The change removes four copies of worker binding/admission logic. It deliberately preserves existing operation-specific wrappers and native results for peer compatibility. This is a common authority/context prerequisite, not a claim that the final unified transport has already replaced all chat-specific wire operations.

## Practical next path

1. Thread this context as an internal native request context at the native daemon dispatch seam, alongside the existing Services/RouteContext. Central place resolution must use its canonical Project/Place and reject conflicting caller target IDs. Do not encode authority in a caller header
2. Keep the current finite route table as the admitted surface and a centralized policy for read, queued mutation and actor-aware backend operation classes. Reuse native method/body/result semantics rather than adding another Git/Files/Docs/Terminal schema for every feature
3. Native queued services continue calling context admission after validation and locking. Their linked-project guards remain effective on ordinary native machine requests; the authenticated canonical-context path is explicit and must not strip headers or weaken guards to reach services
4. Negotiate a versioned native-context capability before a future native-route transport is exposed. Keep current chat wrappers as compatibility aliases that resolve the same context until old peers are retired. Unknown routes, operations, transports and destinations still fail closed
5. Keep routed chat messaging, tasks and provider/network actions on backend actor-aware authority. Selecting a native transport does not turn a full-machine credential into backend actor identity. Preview still requires verified listener ownership; this consolidation supplies no arbitrary proxy or destination authority

This lets future renderer work select one authenticated native transport per chat while the backend maintains one canonical authority seam. It does not authorize generic native commands, scoped-member filesystem access or arbitrary server relaying.

## Evidence

One focused behavior check: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'full machine sessions resolve'` from `apps/daemon`: 1 passed / 101 assertions / exit 0. Existing disposable routed fixture covers native read parity, viewed mutations, selected Git writes, branch actions, managed configured servers, exact-place/sibling-worktree behavior, full grant/readability checks, stale/missing/cross-backend mappings and queued revoke. No new feature tests or broader passes were added.

Five changed worker files passed scoped Biome and whitespace checks. Daemon typecheck exited 1 with diagnostics outside these changes in browser-electron tests and imported desktop transport/filesystem types; no changed-path errors. A single combined critical authorization review found no regression across the helper and four migrations. Old peer compatibility is structurally preserved: protocol and wire files were untouched.

The parent was resolving unrelated merge conflicts when work began; only the five worker files were edited here. No staging, commit, PR, Electron, live host, full suite or restart was performed.

Tested base `7aacf8ce1de2108a2dd3aa78ea29ee3343eabff2` plus uncommitted worker SHA-256:

```text
e825f24f1d6d1c4aa43d052dc693953d770a89f1b1a221bd1a1363c6ea60d3e6  apps/daemon/src/backend/worker/workspaceContext.ts
953b3d164bf1548b521bc35da2ea64dd5859c3d576c4361a7db7b8864a9067a7  apps/daemon/src/backend/worker/gitReads.ts
1e11c3b12a04ae2184d41cf9384922117f91e6af437746cecf7a0ac34971a1b6  apps/daemon/src/backend/worker/gitActions.ts
d68ddcc637bd38e2754f5621febcc4d341a155172c7b987de062cc157a191628  apps/daemon/src/backend/worker/gitViewed.ts
fbcda764146fe51b4cefc1073c4d2eb9632e8b21e54bfd758b527be1c6d3a3a5  apps/daemon/src/backend/worker/servers.ts
```
