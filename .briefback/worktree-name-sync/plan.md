# Personal worktree names across desktop and web

**Feature task** `CLO-1072`

Worktree headers previously read names from each renderer's storage. The desktop and browser therefore showed different names even for the same daemon project. The actor-scoped sidebar order in `apps/daemon/src/db/clientState.ts` established the routing and isolation for personal project UI state.

Store names on the daemon that hosts the worktree, scoped by project and actor. Carry them through the project snapshot and live events. The user sets names again after updating. The device stores names when explicitly saved. A saved name follows the worktree's path aliases through a Git branch rename. The branch remains the fallback. Clients connected to older daemons continue to use their existing renderer storage.

The duplicate native tooltip was removed separately in `8d06564ab`. The enrolled worktree rename test and scoped Biome check passed.

## Device persistence and project feed

**Stage task** `CLO-1074`

- [x] Add actor-scoped persistence, an atomic update route, a snapshot field, and a scoped event. Record clear operations so the latest edit wins when paths are matched.
- [x] Verify isolation between users and projects and that aliases resolve to the latest explicit edit.

Validate `WorktreeNamesUpdate` in `packages/protocol/src/clientState.ts`. `PUT /v1/projects/:id/worktree-names` merges updates by path alias. An empty string clears a name and an omitted name extends existing aliases. The project snapshot and the actor-scoped `worktreeNames.upserted` event carry the name document. A missing document starts at revision zero. A daemon without the feature omits the snapshot field.

Use `apps/daemon/src/db/clientState.ts` and `db/migrations.ts` for persistence. Publish the state through `domain/snapshots.ts`, `store.ts`, and `http/routes.ts`. Verify through the daemon's client-state tests and the workspace route policy tests.

Implemented in `f5e55293a` and simplified in the follow-up. The regression check covers a newer rename winning against an earlier clear when their paths are recognized as aliases.

## Desktop and web rendering

**Stage task** `CLO-1073`  
**Depends on** the persistence and feed contract in `CLO-1074`.

- [x] Route snapshots and updates to the sidebar naming store for the correct device. Opening the workspace leaves old renderer names in storage and displays the daemon's names.
- [x] Update the name without a reload when a device reports a change. Confirm the browser uses the saved name in the same worktree controls as desktop and that old daemons still support local names.
- [x] Run focused data-flow and routing tests and inspect the worktree headers in the app.

Reuse `packages/app/src/stores/WorktreeNames.ts`, `RootStore.ts`, and the scope helper in `features/agents/worktreeCards.ts`. Add the transport operation in `packages/app/src/daemon` and use the existing drawer and header controls. Verify with the fixture transport and the enrolled-workspace tests, plus a rendered UI check. Deliver to the current chat branch.

The enrolled browser test starts with old renderer names in both clients and shows the Git branch until the desktop saves a name. A clear in desktop takes effect in the browser. The Electron capture from the original change showed the device name in the sidebar and composer at a 960 px window width. The browser test confirms the sidebar header has no duplicate native tooltip.

The follow-up passed 17 focused app tests, eight daemon client-state tests, two workspace protocol tests, the app typecheck, and scoped Biome checks.
