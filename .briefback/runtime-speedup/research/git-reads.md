# Stage 2 (`CLO-957`) — Git reads, worktrees, status, PR reads, and git shim

## Findings

1. **Worktree lists (`projectWorktrees`, `folderGit`)**:
   - On the largest project (`prj_01M8PE8PDDGFZN6BK1CENJ2QZ6`, 5 folders, 13 worktrees, 68k files each), baseline cold reads took **7,254 ms / 91 git spawns**; `git status --porcelain` across 13 worktrees dominated because `GIT_OPTIONAL_LOCKS=0` never saves refreshed index stat data and `core.untrackedCache` is off.
   - `TREE_KEEP_MS` was only **10 s**, and `apps/daemon/src/http/server.ts` called `forgetTreeReads()` twice on every non-`GET` request (chat sends, tasks, settings, viewed marks, plans, commands), wiping all 13 worktrees' cached counts constantly.
   - Even warm reads ran **69 spawns** (296 ms) because `merge-base`, `rev-list --count`, `for-each-ref`, `symbolic-ref`, and `resolveRef` (`rev-parse` x 3) were unbatched and uncached.
   - On `prj_01M85ZB17R3R8K43WTQ1WVMTEA`, uncached `git merge-base` alone took up to **1,377 ms**.

2. **Private index copy (`apps/daemon/src/git/privateIndex.ts`)**:
   - Copying `.git/index` into a daemon-owned directory (`<dataDir>/git-indexes`) and running status with `GIT_INDEX_FILE=<copy>`, `GIT_OPTIONAL_LOCKS=1`, `-c core.untrackedCache=true`, `-c core.splitIndex=false`, `-c core.fsmonitor=false` cuts a 68k-file `git status` from **300–961 ms** to **~96–110 ms** without ever writing to the user's repository, real index, or git config.
   - Preserving the real index's mtime (floored to whole seconds) on the copy preserves Git's racy-git detection for same-second edits after `git add`.
   - Fingerprinting `{dev, ino, size, mtimeNs, ctimeNs, trailing 32-byte checksum, sparse-checkout stat}` replaces the copy whenever the real index or sparse-checkout rules change.
   - `-c core.splitIndex=false` flattens split indexes into our private copy without writing `sharedindex.*` files into the user's `.git`.
   - Note on macOS kernel vnode cache: scanning 10 x 68k-file worktrees (680k files) back-to-back evicts kernel vnodes (~260k cap), so a full 13-worktree re-scan takes **2,905 ms** (down from **6,539 ms**, 2.3x faster), whereas a scoped single-worktree invalidation after an edit takes **448 ms** (down from **6,223 ms**, **13.9x faster**) and a warm/SWR list takes **47 ms** (**154x faster than cold**, **6.3x faster than old warm**).

3. **`placeStatus` (`GET /v1/projects/:id/git/status`)**:
   - Git disables its `UNTR` untracked cache whenever `--untracked-files=all` is passed (keeping status at ~385 ms even with a warm private index).
   - Running `--untracked-files=normal` first (using `UNTR`, ~98 ms) and expanding only reported untracked directories (`? dir/`) via `git ls-files --others --exclude-standard -z -- <dirs>` gives byte-for-byte identical output (including nested git repos) while dropping warm live `placeStatus` on the 68k-file repo from **460 ms (15 spawns)** to **110 ms (5 spawns)**.

4. **`comparisonOptions` (`gitBaseOf`) and PR reads**:
   - Live daemon logs showed `GET /v1/projects/:id/git/pull-requests` (5,962 slow calls, p50 6.1 s, p95 22.1 s), `GET /v1/projects/:id/git/pull-request` (1,656 slow calls, p50 5.3 s), `GET /v1/projects/:id/chats/:id/pull-requests` (546 slow calls, p50 5.0 s), and `GET /v1/projects/:id/git/github-access` (377 slow calls, p50 2.5 s).
   - Root causes:
     - Hard 15 s / 30 s TTLs with no stale-while-revalidate: every focus/poll past 15–30 s blocked on GitHub GraphQL.
     - `GitHubAppAuth.checkRepository` had no caching and no in-flight deduplication, scanning `/user/installations` + `/user/installations/:id/repositories` on every call; `withRepositoryToken` only cached the single requested repo and discarded all other repos returned on the same page.
     - `GitHubGitTransport.route` spawned 2–3 git commands on every `useApp(place)` check (`baseHint`, `read`, `readHistory`); keying a 15 s cache on `.git/config` stat drops 13-worktree `useApp` from **173 ms (26 spawns)** to **2 ms (0 spawns)**.
     - `checkHistoryBranch` spawned `git check-ref-format` on every `readHistory` call; simple ASCII branch names are now validated in JS with zero spawns.
   - Implemented `TtlCache.getStaleWhileRevalidate`, SWR on `PullRequests`, `NativePullRequests`, `ForgeBranchReads`, and `branchPullRequestHistory`, conditional `ETag` / `If-None-Match` (`304 Not Modified`) in `GitHubApi`, `GitHubAppAuth`, and `ForgeBranchReads`, and per-place read deduplication in `listHydratedChatPullRequests`.

5. **Agent `git` wrapper shim (`apps/daemon/src/cli/shim.ts`)**:
   - The previous POSIX shell wrapper forked 6–8 subprocesses per `git` invocation (`dirname`, `cd && pwd -P`, `sed | grep`).
   - Baking `self_raw`/`self_dir` at install time, replacing `sed | grep` with the shell `read` builtin, and fast-pathing common non-commit subcommands cut wrapper overhead from **+13.72 ms** to **+4.00 ms** (p50 **19.36 ms -> 9.29 ms** vs **5.64 ms** real git), with 0 extra subprocess forks.

## Interleaved Benchmark (median of 3 rounds, real `/opt/homebrew/bin/git`)

Repeatable script: `.briefback/runtime-speedup/tools/benchmark-git-reads.ts`.
Output equality verified across all 6 projects, `placeStatus`, and `folderGit` (`EQUAL?: true`).

| Metric | Before (ms / spawns) | After (ms / spawns) | Speedup |
| --- | --- | --- | --- |
| Largest project worktrees cold (13 wt, 68k files) | 7,254 ms / 91 | 5,895 ms / 53 | 1.2x (42% fewer spawns) |
| Largest project worktrees warm / SWR | 296 ms / 69 (expired after 10s) | 47 ms / 13 | 6.3x warm / 154x vs cold (5.3x fewer spawns) |
| Largest project worktrees after 1-worktree edit | 6,223 ms / 82 | 448 ms / 14 | 13.9x (5.9x fewer spawns) |
| Largest project worktrees after full `forgetTreeReads` | 6,539 ms / 82 | 2,905 ms / 26 | 2.3x (3.2x fewer spawns) |
| `placeStatus` warm (live `git status`, 68k files) | 460 ms / 15 | 110 ms / 5 | 4.2x (3.0x fewer spawns) |
| `gitBaseOf` / `useApp` (13 worktrees, warm) | 173 ms / 26 | 2 ms / 0 | 86.5x (0 spawns) |
| `PullRequests.read` past 15s (150 ms API) | 169 ms (1 blocking HTTP, 5 git) | 18 ms (1 bg HTTP, 4 git) | 9.4x |
| `PullRequests.readHistory` past 30s (150 ms API) | 168 ms (1 blocking HTTP) | 12 ms (1 bg HTTP) | 14.0x |
| Agent `git` wrapper shim p50 (real git 5.64 ms) | 19.36 ms (+13.72 ms) | 9.29 ms (+4.00 ms) | 3.4x less overhead |

## Review follow-up fixes and verification (26 December 2026)

1. **Submodule / nested submodule / orphan gitlink index protection (`apps/daemon/src/git/privateIndex.ts`)**:
   - Repos that may contain any submodule, nested submodule, orphan `160000` gitlink (detected across index v2/v3/v4 via big-endian `0x0000e000` mode bytes, `.gitmodules`, or `modules/`), or split index (`sharedindex.*`) run a one-time isolated warmup on an unshared temp file with `--ignore-submodules=all`, then run all subsequent `countChanges` and `placeStatus` reads with `GIT_OPTIONAL_LOCKS=0` and without `core.splitIndex=false`.
   - Verified with `.briefback/runtime-speedup/tools/checks/submodule-index-untouched.sh` and `test/git-private-index.test.ts` (hashing every index under `.git`, `.git/modules/**`, nested `.git/modules/mid/modules/leaf/index`, and embedded `orphan/.git/index`).
   - Re-measured on largest real project (13 wt, 68k files, median of 3 interleaved): cold `5,383 ms -> 5,708 ms`, warm `230 ms -> 27 ms`, after 1-worktree edit `5,390 ms -> 326 ms`, full forget `5,501 ms -> 2,476 ms`, `placeStatus` warm `305 ms -> 103 ms` (`Largest output identical?: true`).
   - Measured on a 10k-file repo with nested submodule (`mid` -> `leaf`) and orphan 160000 gitlink (`orphan`) with stale indexes (median of 3): `countChanges` cold `72 ms -> 111 ms` (1-time warmup), `countChanges` warm `72 ms -> 65 ms`, `placeStatus` warm `86 ms -> 78 ms`, all 4 indexes untouched (`ALL indexes untouched?: true`, `submodule output equal?: true`).

2. **Scoped `forgetTreeReads(path)` real-path containment (`apps/daemon/src/git/state.ts`, `apps/daemon/src/lib/cache.ts`)**:
   - Resolves `realpathSync.native` on `path` and every tracked key in `changeReads`/`submoduleReads` (`TtlCache.keys()`); drops any kept tree containing `path` or contained in `path` (handles subfolders and symlinks like `/tmp`, `/var`), and drops all kept entries if `path`'s real path cannot be read.
   - Verified then with a script and `test/git-state.test.ts`; removed after the second review, below.

3. **PR freshness for action callers**:
   - `merge` (`gitBranchMerge.run` + `PullRequests.mergePullRequest`), `triage` & `merge when ready` (`prTriage.ts` -> `readTriageDetails`), `create` (`createPullRequest.ts` / `nativeCreatePullRequest.ts`, plus `destinationFresh=1` bypassing SWR), and `branch delete` (`gitSwitch.deleteBranch`) all bypass SWR caches and read live state (and call `pullRequests.forget(place)` around writes).
   - Fixed `discoverChatPullRequest` (`apps/daemon/src/domain/chatPullRequests.ts`), which runs after a worktree turn ends, to call `pullRequests.read(place, false, undefined, false, true)` (`fresh = true`) so it never receives a stale SWR "no PR" answer for a PR opened during the turn.

4. **GitHub grant, repo list, and ETag lifecycle (`apps/daemon/src/github/appAuth.ts`)**:
   - Added `authGeneration` fencing on `disconnect()`, `authorize()` persistence, and `login_required` so in-flight checks/API calls cannot write back grants or ETags after sign-out or account switch; cleared `etags` on `invalidateRepositoryGrant`. Every `grants` and `etags` entry is also bound to `entry.token === token`.
   - `checkRepository` always verifies against GitHub via conditional ETag (`If-None-Match` -> 304) with in-flight deduplication (never bypassing GitHub for 3 minutes). Longest window a revoked repository grant still passes: `checkRepository` **0 ms before / 0 ms after** (`PullRequests.#access` for detached HEAD remains 60 s before/after); `withRepositoryToken` **3 minutes before / 3 minutes after** (invalidated immediately on 401/403/404 or `checkRepository` observing revocation).

5. **`ForgeBranchReads` 304 after eviction (`apps/daemon/src/git/comparisonBranch.ts`)**:
   - Never sends `If-None-Match` unless `this.#answers.peekStale(key)` holds a non-undefined value (dropping stale ETags on miss), bounds `#etags` to `limit`, and retries unconditionally once if a `304` ever arrives without a cached value.

## Exact patches needed outside `CLO-957` owned paths

### 1. `apps/daemon/src/daemon.ts` (owned by `CLO-960`)

Wire private index storage into `config.dataDir` (so `UNTR` caches persist across daemon restarts) and pass per-run `cwd` to `treeReadsAfterRest` so a finished agent turn only invalidates its own worktree instead of all worktrees of all projects:

```diff
--- a/apps/daemon/src/daemon.ts
+++ b/apps/daemon/src/daemon.ts
@@ -35,7 +35,8 @@
 import { PullRequests as NativePullRequests } from './git/nativePullRequest';
 import { PullRequests } from './git/pullRequest';
 import { GitRemote } from './git/remote';
-import { treeReadsAfterRest } from './git/state';
+import { setPrivateIndexDir } from './git/privateIndex';
+import { treeReadsAfterRest } from './git/state';
 import { GitSwitch } from './git/switch';
 import { WriteEnvironment } from './git/writeEnv';
@@ -160,6 +161,7 @@
     try {
         const startedAt = Date.now();
         const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
+        setPrivateIndexDir(join(config.dataDir, 'git-indexes'));
         // Before the engines: runs read `config.systemSkillsDir` when they start.
         const skills = new SkillsService(store, config);
@@ -569,7 +571,7 @@
                 if (event.data.type === 'run.upserted' && isTerminalRunStatus(event.data.run.status))
                     browser.closeRun(event.data.run.id);
             }
-            treeReadsAfterRest(events, atRest);
+            treeReadsAfterRest(events, atRest, runId => getRunWork(store.db, runId).cwd);
             if (events.some(event => ['run.upserted', 'chat.deleted', 'project.deleted'].includes(event.data.type)))
                 power.refresh();
         });
```
*(Ensure `getRunWork` is imported from `./db/runs` in `apps/daemon/src/daemon.ts`.)*

### 2. `apps/daemon/src/http/server.ts` (owned by `CLO-960` / HTTP layer)

Stop wiping `forgetTreeReads()` on every non-`GET` request (chat messages, tasks, settings, viewed marks, plans, PR archives). Only clear tree reads on routes that can mutate working trees or workspaces (and `POST /v1/commands` only if needed, or inside workspace/project commands):

```diff
--- a/apps/daemon/src/http/server.ts
+++ b/apps/daemon/src/http/server.ts
@@ -107,8 +107,13 @@
         if (match.localOnly && authenticated) {
             return forbidden('Client confirmation codes are available only on the enrolled machine');
         }
 
         // What the lists of worktrees kept of the trees (`forgetTreeReads`) is not good after a request that changes something: the list the person asks for next shows the change.
-        const changes = match.method !== 'GET';
+        // Skip read-only metadata mutations (viewed marks, PR archives, commit message drafts, tasks, chats, settings, plans) that never modify working trees.
+        const changes =
+            match.method !== 'GET' &&
+            (/^\/v1\/projects\/[^/]+\/(?:git\/(?!viewed$|message$|pull-requests\/archive$)|fs\/|docs|files|worktrees|workspaces|folders\/trash)/.test(
+                url.pathname
+            ) ||
+                url.pathname === '/v1/commands');
 
         if (changes) forgetTreeReads();
```
*(Follow-up in `CLO-960` `commands.ts` / `routes.ts`: removing `url.pathname === '/v1/commands'` above and calling `forgetTreeReads(cwd)` inside workspace/worktree-mutating commands and `gitOperation` avoids wiping all 13 worktrees on `chat.send`, `task.*`, and `settings.*` commands.)*

### 3. `apps/daemon/src/http/routes.ts` (owned by `CLO-960`)

Pass `place.path` into `gitOperation` / `forgetTreeReads(place.path)` when mutating a single worktree so edits/commits/discards/stages in one worktree keep the other 12 worktrees warm:

```diff
--- a/apps/daemon/src/http/routes.ts
+++ b/apps/daemon/src/http/routes.ts
@@ -383,7 +383,7 @@
     // A merge or a commit can be followed by a second request to sync. Allow it to arrive before replacing the daemon.
     const gitBusy = () => gitOperations > 0 || Date.now() - gitFinishedAt < 1000;
-    const gitOperation = async <T>(work: () => Promise<T>): Promise<T> => {
+    const gitOperation = async <T>(work: () => Promise<T>, path?: string): Promise<T> => {
         if (shuttingDown)
             throw unavailable('Clowdy is restarting. Try again', undefined, { key: 'daemon_e94671e1d0b2' });
 
         gitOperations++;
         try {
             return await work();
         } finally {
             gitOperations--;
             gitFinishedAt = Date.now();
             // A sync answers with a stream at once and changes the tree after the request is over: what the lists of worktrees kept is forgotten when the write ends too.
-            forgetTreeReads();
+            forgetTreeReads(path);
         }
     };
```

## Changed at integration (`a4965980f`)

What this note says of stale-while-revalidate no longer holds: counts, pull request answers, histories and branch protection are kept
for their own time (10, 15, 30 and 30 s) and then read again before anything is answered. Only a branch's protection is held longer, for
GitHub to confirm with a 304. The "SWR" rows of `tools/benchmark-git-reads.ts` therefore wait for GitHub again.

## After the second review

- A list read again costs what the files cost. macOS keeps 263,168 files in its cache (`kern.maxvnodes`), and the 13 worktrees of the largest project hold about 900,000, so each round
  reads them from the disk's own structures again: 228 ms a tree against 72 ms for the same tree read twice in a row. One `status` at a time takes 2,968 ms and eight 2,711 ms, so more
  at once gives nothing. Only knowing which trees did not change would (a file watcher), and a missed event there is a wrong count.
- Forgetting one tree at a time was removed (its numbers above, 326 and 334 ms after an edit, no longer apply). One round on the fixed code, output identical in all six projects, largest
  project: after a change 5,512 to 2,790 ms, kept 254 to 24 ms, first ever 6,263 to 5,950 ms, `placeStatus` 315 to 99 ms, the agents' `git` 16.5 to 7.5 ms (git alone 4.8 ms).
- The race of the gitlink check: 9 of 600 rounds before, 0 of 600 after, with the index swapped about 0.2 ms into the read.
