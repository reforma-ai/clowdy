# Stage 6 independent review

Reviewed December 8, 2026 at `4be298a5aae55f7621be8f95dc518646385f6175` with the Stage 6 backend, protocol, web and desktop changes uncommitted. No production code was changed during this review.

The browser profile routes call the same `BackendTasks` methods as native routes. Those methods check exact-Space access, require an Organization administrator for profile writes, retain profile IDs, and reject new assignments to archived profiles. The desktop source refreshes assignment lists independently of board revisions and drops cached data when access is refused. The web editor discards stale reads and locks after a failed write. No broader refactor was warranted by the paths inspected.

Commands run from the worktree, all exit 0:

- `bun test apps/daemon/test/backend-browser-admin.test.ts apps/daemon/test/backend-tasks.test.ts apps/daemon/test/backend-auth.test.ts --timeout 20000`: 27 tests, 263 assertions
- `bun run --cwd apps/web test`: 30 tests
- `bun run --cwd apps/desktop test -- src/renderer/features/settings/projects/AiMembersSection.test.tsx src/renderer/features/backends/taskSource.test.ts src/renderer/features/tasks/DetailPanel.test.tsx`: 79 tests
- `bun run --cwd apps/daemon typecheck`
- `bun run --cwd packages/protocol typecheck`
- `bun run --cwd apps/web typecheck`
- `bun run --cwd apps/desktop typecheck`
- `bunx biome check apps/daemon/src/backend/authHttp.ts apps/daemon/test/backend-browser-admin.test.ts packages/protocol/src/backend.ts apps/web/src/administration/AiProfiles.tsx apps/web/src/administration/AiProfiles.test.tsx apps/web/src/administration/Spaces.tsx apps/web/src/administration/Spaces.test.tsx apps/desktop/src/renderer/features/backends/taskSource.ts apps/desktop/src/renderer/features/backends/taskSource.test.ts apps/desktop/src/renderer/features/tasks/AssigneeSection.tsx apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx apps/desktop/src/renderer/features/settings/projects/AiMembersSection.test.tsx`: 12 files
- `git diff --check`

The browser-to-second-member assignment flow was not independently exercised. The backend test covers assignment after browser profile creation; the earlier disposable browser evidence covers administration and member inspection, not a desktop assignment. Native Electron visuals, live access changes across web and desktop, packaged builds, real credentials or providers, and the full suite were not checked. Earlier browser and desktop evidence is in `stage6-browser-checks.md` and `stage6-desktop-checks.md`.
