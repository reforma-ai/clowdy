# Stage 3 legacy cleanup checks

Checked 2026-12-07 in the WDHNSJDK worktree at `3e699ee3cea8713255a81caf2cf9b2b77a7faba2`, with existing Stage 2 and Stage 3 changes uncommitted. No commit, restart, or live GitHub write was performed. The independent authorization/transport review may change other files concurrently.

Removed GitHub CLI discovery, installation and login from the setup service. Git installation remains available through `GET /v1/github` and `POST /v1/github/install`, with `git` the only accepted tool. Removed the legacy login routes, desktop transport/store methods, protocol fields and `no_gh` fixture states. The App device-flow routes remain covered. Copilot integrations and development tooling were left alone.

The cleanup also found that the desktop publish error parser recognized only the former `Created …` prefix. It now recognizes `Connected …`, preserving the disabled publish action and the sidebar's Publish branch recovery after a failed push.

## Results

- Daemon: `bun test apps/daemon/test/{github-setup,github-connection,github-api,github-git-transport,git-pull-request,git-create-pull-request,git-publish}.test.ts --timeout 20000`: exit 0, 206 passed. The setup regression plants a fake gh executable, proves it is never called, rejects installation of gh with 400, and verifies both legacy login routes return 404.
- Daemon: `bun run --cwd apps/daemon typecheck`: exit 0 on the final run.
- Protocol: `bun run typecheck` and `bun run test` from `packages/protocol`: exit 0; 200 tests passed across 12 files.
- Desktop: focused adapters, fixtures, store, settings, summary blocks and contextual access tests: exit 0, 334 passed across 11 files. Command used `bunx vitest run` with `fixtureGitHubSetup.test.ts`, `fixtureGitHubApp.test.ts`, `projectsTransport.test.ts`, `GitHubStore.test.ts`, `GitHubSection.test.tsx`, `fixtureTransport.test.ts`, `SummaryBlocks.test.tsx`, `GitHubAccessActions.test.tsx`, `PublishAccessSteps.test.tsx`, `gitSummary.test.ts` and `GitHubSetup.test.tsx`.
- Desktop: `bunx vitest run src/renderer/features/changes/ChangesRemote.test.tsx src/renderer/features/changes/publishRepository.test.ts`: exit 1; 158 passed, one failed. The remaining failure is `keeps the last checked-out branch history when its worktree disappears`: expected `feature/switched`, received `clowdy/ab12cd34`. That test and the branch-history implementation were unchanged by this cleanup; a baseline before the existing Stage 2/3 work was not available.
- Desktop: `bun run --cwd apps/desktop typecheck`: exit 1 with two errors outside the cleanup: `BrowserViewport.tsx:231` passes an unsupported Popover ref; `stream/markdown/components/Link.tsx:28` uses the unsupported target `clowdy-preferred-browser`. The renderer failure prevents the scripts typecheck chained after it.
- Scoped Biome checks and `git diff --check`: exit 0.
- Source search: no `no_gh` remains in desktop/protocol source; no executable gh invocation remains in daemon source-control/setup modules. Remaining gh references in Copilot integrations are outside this replacement's scope.

No live GitHub authorization, visible app flow, remote daemon or Windows runtime check was performed. The parent retains integration review and commits.
