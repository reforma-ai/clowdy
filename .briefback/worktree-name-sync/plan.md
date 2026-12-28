# Personal worktree names across desktop and web

**Feature task** `CLO-1072`

Worktree headers and the other worktree controls currently read names from renderer storage through `packages/app/src/stores/WorktreeNames.ts`. The desktop and browser therefore see different names even when a browser is displaying the desktop's daemon project. The existing actor-scoped sidebar order in `apps/daemon/src/db/clientState.ts` establishes the routing and isolation for personal project UI state.

Store names on the daemon that hosts the worktree, scoped by project and actor. Carry them through the project snapshot and live events. Keep the existing path aliases and migrate the renderer's saved names when the daemon supports the feature. A saved name still applies to the same worktree through a Git branch rename. The branch remains the fallback. Local-only installations and older daemons can continue to use renderer storage. Git branch operations are outside the scope.

The duplicate native tooltip was removed separately in `8d06564ab`. The enrolled worktree rename test and scoped Biome check passed.

## Device persistence and project feed

**Stage task** `CLO-1074`

- [x] Add actor-scoped persistence, an atomic update route, a snapshot field, and a scoped event. The device records clear operations so a stale import cannot restore a deleted name.
- [x] Verify isolation between users and projects and that an import preserves device-side changes.

In `packages/protocol/src/domain.ts`, define `WorktreeName` with `keys: string[]` and `name: string`, `WorktreeNamesDocument` with `names: WorktreeName[]` and `revision: number`, and `WorktreeNamesUpdate` with `names: { keys: string[]; name?: string }[]` and optional `import: boolean`. Validate inputs in `clientState.ts`. Add `PUT /v1/projects/:id/worktree-names` in the protocol and daemon routes. Add the project snapshot field `worktreeNames` and the actor-scoped event `worktreeNames.upserted` with `worktreeNames` in its payload. A missing document starts at revision zero. Each update merges changes into the existing entries by path alias. An empty string clears a name, an omitted name only extends existing aliases, and an import only adds missing names. A daemon without the feature omits the field.

Use `apps/daemon/src/db/clientState.ts` and `db/migrations.ts` for persistence. Publish the state through `domain/snapshots.ts`, `store.ts`, and `http/routes.ts`. Verify through the daemon's client-state tests and the workspace route policy tests.

Implemented in `f5e55293a`. The focused daemon checks passed 43 tests, the workspace protocol checks passed 289 tests, and package typechecks passed. The daemon client-state suite passed all eight tests again after the review fix that uses explicit edit revisions when discovering aliases. The regression check covers a clear winning against an imported name and a newer rename winning against an earlier clear.

## Desktop migration and web rendering

**Stage task** `CLO-1073`  
**Depends on** the persistence and feed contract in `CLO-1074`.

- [x] Route snapshots and updates to the existing sidebar naming store for the correct device. The desktop uploads its locally saved names without overwriting a rename or clear on the daemon.
- [x] Update the name without a reload when a device reports a change. Confirm the browser uses the saved name in the same worktree controls as desktop and that old daemons still support local names.
- [x] Run focused data-flow and routing tests and inspect the worktree headers in the app.

Reuse `packages/app/src/stores/WorktreeNames.ts`, `RootStore.ts`, and the scope helper in `features/agents/worktreeCards.ts`. Add the transport operation in `packages/app/src/daemon` and use the existing drawer and header controls. Verify with the fixture transport and the enrolled-workspace tests, plus a rendered UI check. Deliver to the current chat branch.

The five affected app suites passed 283 tests. The focused worktree cases passed 17 tests again after the review fixes, and the app typecheck passed. The enrolled browser test receives an existing desktop name, ignores a stale browser-local name, and responds to a clear with repeated aliases. An oversized legacy entry does not block that import. The Electron capture shows the synced name in the sidebar and composer at a 960 px window width. A DOM assertion confirms the sidebar header has no duplicate native tooltip. The production web build passed. No live server was updated.
