# Native GitLab through glab

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** GitLab repositories get what GitHub repositories get through `gh`, through the official `glab` CLI: setup in Settings > Source Control, merge request status and history, Create MR, and Publish repository.
**Approach:** A `gitlab/` daemon module mirrors `github/setup.ts` and the native `gh` paths: one `glab` runner with a sanitized environment, a list of GitLab hosts (gitlab.com, explicit registrations and authenticated glab discoveries), and REST v4 calls through `glab api --hostname`. The native pull request, create and publish services delegate to the GitLab twins when `origin` is on a GitLab host; the protocol gains `provider: 'gitlab'` and `/v1/gitlab*` routes; the desktop varies words and actions by provider.
**Tasks:** `CLO-359` (depends on `CLO-358`)

**Decisions**

- `glab` is the only door to GitLab. Clowdy never reads, stores or asks for a token; there is no GitLab App or OAuth application of Clowdy. Ordinary Git never depends on `glab`.
- Every `glab` run drops `GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN`, `OAUTH_TOKEN`, `CI_JOB_TOKEN`, `GITLAB_HOST`, `GITLAB_URI`, `GITLAB_URL`, `GL_HOST`, `GLAB_ENABLE_CI_AUTOLOGIN`, `GLAB_DEBUG_HTTP`, `CI`, `GITLAB_CI` from the environment (checked on 2026-12-10: an env token overrides the stored per-host token, so it would be sent to any host), and sets `NO_COLOR=1`, `GLAB_CHECK_UPDATE=false`, `NO_PROMPT=true`. So only glab's own stored credentials are used, each with the host it was stored for.
- GitLab hosts: `gitlab.com` is built in; a self-managed host is GitLab when glab positively reports its configured login authenticated, or when the user added its hostname in Settings > Source Control (daemon `app_settings` key `gitlabHosts`, a JSON list of lower-case hostnames without port). A remote matches by hostname with any port stripped; nested groups are kept in `owner`. `github.com` and `ssh.github.com` cannot be added. Unlisted hosts keep today's behavior (two-component paths go to `gh`, nested paths are `unknown_host`); no host is probed or guessed. A listed host is never sent to `gh`.
- Reads and writes use REST v4 through `glab api --hostname <host>` (stable across self-managed versions, unlike GraphQL fields). Project ids are the URL-encoded full path (`group%2Fsub%2Fproject`). Raw `-f` fields are used for values (checked: `glab api -f` does not read `@file` values).
- MR read: `projects/:id/merge_requests?source_branch=<b>&state=all&order_by=created_at&sort=desc&per_page=20` plus `projects/:id` (`default_branch`), choose with `choosePullRequest`; for an open chosen MR also read `merge_requests/:iid` (`detailed_merge_status`, `head_pipeline`), `merge_requests/:iid/approvals` and `pipelines/:pid/jobs?per_page=100`. MRs from another project (`source_project_id !== target_project_id`) are not the branch's own. History pages with `--paginate` and `per_page=100`.
- Mapping: `opened` → `open` (`draft` when `draft`), `merged` → `merged`, `closed`/`locked` → `closed`; `detailed_merge_status` `mergeable` → mergeable, `conflict`/`need_rebase` → conflicts, `checking`/`unchecked`/`preparing`/`approvals_syncing` → absent, others → blocked; approvals: `approvals_left > 0` → `review_required`, `approved` with a rule → `approved`; jobs: `success` → passing, `failed`/`canceled` → failing (an `allow_failure` failure is skipped), `skipped`/`manual` → skipped, the rest pending; 100 jobs read means `truncated`.
- Sign-in: gitlab.com through `glab auth login --hostname gitlab.com --device` in `LoginSessions` (prints a one-time code and `https://gitlab.com/oauth/device`, checked 2026-12-10), so the UI is the gh one. A self-managed host signs in with `glab auth login --hostname <host>` in a terminal the user watches (the operation runner), because device and web OAuth on self-managed need an OAuth application on that instance; glab asks for a token or a browser there itself. After a sign-in, where glab's `git_protocol` for the host is `https` and git has no `credential.https://<host>.helper`, the daemon sets that helper to `!<glab> auth git-credential` (the twin of `gh auth setup-git`).
- Create MR reuses `CreatePullRequests` (agent-written title and body, attribution footer, desktop pushes first, base = the comparison base) with a GitLab adapter: `repository/branches/:b` for commits, open MRs for the branch, `POST merge_requests` with `source_branch`, `target_branch`, `title`, `description` → `web_url`. The existing browser form stays as the menu fallback (no second browser path).
- Publish: `glab api user`, `groups?min_access_level=30` for namespaces; `POST projects` with `name`, `path`, `namespace_id`, `visibility` (`private` or `public` from the dialog's Private box), `description`; the remote is the returned `ssh_url_to_repo` or `http_url_to_repo` per glab's `git_protocol` for the host; then the same `git remote add` and first push as GitHub.
- Protocol: `GitPullRequestInfo` and `GitBranchPullRequests` gain `provider?: 'gitlab'` (absent is GitHub). `no_gh` and `not_signed_in` mean the host's CLI is missing or not signed in for that host. `gitLabCreate` is set for any GitLab host whose push URLs name the fetch project. `GitPublishRequest` gains `provider?: 'gitlab'`, `host?`, `namespace?`; `GET /v1/git/gitlab/account?host=` answers like the GitHub account. New `GitLabSetup` in `packages/protocol/src/gitlab.ts` with `/v1/gitlab`, `/v1/gitlab/install`, `/v1/gitlab/sign-in`, `/v1/gitlab/sign-in/cancel`, `/v1/gitlab/hosts` (POST add, DELETE remove) and the `gitlab.changed` event.

**Reuse:** `LoginSessions` (`apps/daemon/src/providers/login.ts`), `installPlan` (`apps/daemon/src/github/installers.ts`), `OperationRunner`, `TtlCache`, `Slots`, `runProgram`, `inheritedEnv`, `choosePullRequest`/`assemblePullRequest` (`apps/daemon/src/git/pullRequestRollup.ts`), `db/pullRequests.ts` history and archives, `GitRemote.pushOnLine`, desktop `ToolCard`, `SignInPlate`, `PublishRepositoryDialog`, `gitLabMergeRequestLink`.

## Out of scope

- A Clowdy GitLab App or OAuth application, token storage in Clowdy, sign-out.
- Guessing or probing self-managed hosts; reading glab's config to discover hosts.
- Merging, approving or commenting on MRs; CI logs.
- Remote writes to real GitLab servers: checks use fake `glab` scripts and a local fake GitLab HTTP server with an isolated `GLAB_CONFIG_DIR`.

## Stage 1 — Daemon foundation: hosts, glab runner, setup

**Depends on:** None.
**Tasks:** `CLO-359`

**This stage:** Fixes the shared contract (all protocol types and routes of the feature) and gives the daemon its GitLab identity and setup: which hosts are GitLab, where `glab` is and whether it is signed in per host, installing `glab`, signing in (device flow for gitlab.com, terminal for self-managed), and adding or removing self-managed hosts.

- [x] Complete
  - [ ] Protocol types, routes and event for setup, hosts, account, provider fields and publish fields
  - [ ] `GitLabHosts` store and `isGitLabHost` matching (port stripped, github hosts refused)
  - [ ] `Glab` runner: locate, sanitized environment, per-host signed-in check with the account login
  - [ ] `GitLabSetupService`: tool state, install, device sign-in, terminal sign-in, credential helper, hosts
  - [ ] Routes wired in the daemon; fake-glab tests

**Read**

- `.briefback/native-gitlab/research/current.md` — the gh map this mirrors
- `apps/daemon/src/github/setup.ts`, `apps/daemon/test/github-setup.test.ts` — the twin and its test pattern

**Files**

- `packages/protocol/src/gitlab.ts` — create: GitLab setup types cannot live in `github.ts`, which is GitHub's
- `packages/protocol/src/git.ts`, `api.ts`, `events.ts`, `index.ts` — provider fields, routes, event
- `apps/daemon/src/gitlab/hosts.ts`, `glab.ts`, `setup.ts` — create
- `apps/daemon/src/github/installers.ts` — `glab` packages
- `apps/daemon/src/providers/login.ts` — `parseSignInOutput`: glab's 8-character code
- `apps/daemon/src/http/routes.ts`, `apps/daemon/src/daemon.ts` — routes and wiring

**Done when:** a fake `glab` can be installed, signed in for gitlab.com and a self-managed host, and hosts added and removed through the routes, with no GitLab token variable reaching `glab`.
**Verify:** `cd apps/daemon && bun test test/gitlab-setup.test.ts --timeout 20000`
**Commits:**
- `0dffff6c2` feat(daemon): add glab setup, GitLab hosts and the GitLab contract — checked: gitlab-setup + providers-login tests (18 + 25 pass), daemon and desktop typecheck (only pre-existing `browser-electron.test.ts` errors), scoped Biome. Not checked: a real device or terminal sign-in (needs a real account), Windows.

## Stage 2 — Merge request status and history

**Depends on:** Stage 1.

**This stage:** A place whose `origin` is on a GitLab host shows its branch's merge request with the right target branch, state, approvals, mergeability and pipeline checks, and the branch's MR history with local archives, through `glab api`. Nested groups are kept; another project's MR is not the branch's; failures map to `no_gh`, `not_signed_in` or an `unavailable` reason in our words.

- [x] Complete

**Files**

- `apps/daemon/src/gitlab/mergeRequests.ts` — create: GitLab REST reads and mapping
- `apps/daemon/src/git/nativePullRequest.ts` — delegate `read`, `readHistory`, `archiveHistory`, `baseHint`, `forget` for GitLab hosts
- `apps/daemon/src/git/githubRemote.ts` — `remoteAccess` keeps gitlab.com out of `gh`
- `apps/daemon/test/gitlab-merge-requests.test.ts` — create

**Done when:** fake-glab tests pass for nested groups, pagination, auth failure, MR target selection, fork exclusion and the mapping, and GitHub tests still pass.
**Verify:** `cd apps/daemon && bun test test/gitlab-merge-requests.test.ts test/git-pull-request.test.ts --timeout 20000`
**Commits:**
- `c1e3793e0` feat(daemon): read GitLab merge requests through glab — checked: 7 fake-glab tests; GitHub suites (git-pull-request, github-native-mode, git-create-pull-request, git-publish, github-setup) 194 pass. Not checked: a real GitLab server.

## Stage 3 — Create MR and Publish to GitLab

**Depends on:** Stage 2.

- [x] Complete

**Files**

- `apps/daemon/src/git/nativeCreatePullRequest.ts` — host adapter, GitLab adapter
- `apps/daemon/src/gitlab/publish.ts` — create: GitLab account and publish
- `apps/daemon/src/http/routes.ts` — publish dispatch by provider, GitLab account route
- `apps/daemon/test/gitlab-publish.test.ts`, `gitlab-create-merge-request.test.ts` — create

**Done when:** fake-glab tests create an MR against the comparison base and publish to a namespace with a real local bare repository as the remote.
**Verify:** `cd apps/daemon && bun test test/gitlab-publish.test.ts test/gitlab-create-merge-request.test.ts --timeout 20000`
**Commits:**
- `bfafee88b` feat(daemon): create merge requests and publish projects through glab — checked: 4 create + 4 publish tests (real bare repository behind an https insteadOf), all GitLab and GitHub suites 252 pass. Not checked: a real GitLab server.

## Stage 4 — Desktop

**Depends on:** Stage 1 (contract); built alongside Stages 2 and 3.

- [x] Complete
  - [ ] Settings > Source Control: GitLab section (glab card, hosts with sign-in, add and remove host)
  - [ ] Changes: GitLab words (merge request, MR, GitLab CLI), setup card, Generate MR plus Create MR on GitLab fallback
  - [ ] Publish dialog: GitHub or a GitLab host, namespace picker, fixtures and tests

**Done when:** focused desktop tests and fixtures show the GitLab states and actions.
**Verify:** `cd apps/desktop && bun run test <changed tests>`
**Commits:** `29cbaba60` transport, store, fixtures; `d037675c6` Settings GitLab section; `550c4f3d3` Publish to GitLab; `7c30ab1dc` Changes MR words and actions; `517e63da4` docs; `01c024897` hostname field width; merged in `041636842` (amended merge with trailer). Checked: desktop typecheck clean, Biome on all 64 changed files clean, focused vitest 39 files / 870 tests pass, settings + daemon + stores 1419 pass with 3 failures also present on base `83ddf5f52` or unrelated (two HttpTransport blob tests, Settings Dictation page). Fixture UI checked in a hidden Electron window by the desktop thread. Not checked: live app against a real daemon and glab, Windows.

## Stage 5 — Integrated check and review

**Depends on:** Stages 2–4.

- [x] Complete
  - [x] Real `glab` against a local fake GitLab server in an isolated config: account, MR read, create, publish
  - [x] Independent review; scoped lint, typecheck, focused tests; record real-server gaps

**Commits:**
- `a2b89969f` fix(daemon): invalidate GitLab source control caches — independent review found pull request answers kept across sign-in and host changes; reviewer ran 255 daemon tests, pass.
- `e76b8b551` fix(daemon): keep glab from posting usage events to GitLab hosts — found by the real-glab test (glab 1.117.0 posts `gitlab_cli_command_used` to the host for each command); checked: `gitlab-real-glab.test.ts` 3 pass (nested read, create with a literal `@` title, signed-out host sees no token although `GITLAB_TOKEN` is in the daemon env, publish into a subgroup with a real push).

## Remaining gaps

- No real GitLab.com or self-managed server, real device or terminal sign-in, or remote write was tested (not authorized); real `glab` 1.117.0 ran only against a loopback fake.
- Windows and Linux installers for `glab` are unverified; Windows tests are skipped.
- The browser MR form link is always `https://`, so a self-managed instance served over plain http gets a wrong link.
- GitLab `internal` visibility is not offered by Publish.

## Real server check (2026-12-10, read-only)

After merging `next` (`1c4de791b`), an isolated test daemon (own data dir) used the user's real `glab` 1.117.0 (keyring login `max`) against `git.flexbe.net`, project `flexbe/frontend-main`, checkout `/Users/bionic/WORK/FLEXBE/frontend-main` on `kachurun/main` (HEAD `96290f1f`), origin default `master`. Only GET calls; no MR, push or remote change. `POST /v1/gitlab/hosts` with the pasted repository URL added `git.flexbe.net` (test daemon DB only); `GET /v1/gitlab` showed it signed in as `max` (gitlab.com signed out). `GET .../git/pull-request` answered `provider: gitlab`, `access: ready`, `gitLabCreate: true`, no current MR. History of `kachurun/main`: MR !3983 merged into `master`; history of `master`: 5 MRs (targets `k_header`, `k_zero`). `GET /v1/git/gitlab/account` answered `max` with 4 groups. No current MR is correct: !3983's head `55e4f0a8` is present locally, HEAD is not its ancestor and the branch has 1 commit of its own past it and `origin/master`. The Flexbe checkout stayed clean. Not checked: the desktop UI against this daemon, a self-managed terminal sign-in.

## Stage 6 — Authenticated host discovery (`CLO-743`)

Awaiting integration on `kachurun/gitlab-host-discovery`. Existing explicit registrations remain persisted; discovered hosts are ephemeral and refreshed before repository classification and Settings reads. `glab auth status --all` runs away from repositories with the existing sanitized environment and telemetry disabled. Only a validated host section with a positive authenticated line is accepted; exit 1 can contain both authenticated and failed hosts. No arbitrary origin becomes a discovery candidate. Raw status output is never logged or exposed.

Local evidence (2026-12-10): glab 1.117.0 (`44790937b`) returns exit 1 because GitLab.com has no token, while confirming `git.flexbe.net` as `max` through the keyring. A fresh in-memory host store with no registered hosts read Changes for `/Users/bionic/WORK/FLEXBE/frontend-main` before Settings: `provider: gitlab`, `access: ready`, `gitLabCreate: true`. Settings afterward showed Flexbe signed in as `max`, GitLab.com signed out. Only read operations were used; no remote changes. This supersedes the earlier manual-registration requirement for authenticated configured hosts and the earlier real-server-check gap for these reads.

Verification at base `eda0d1f830ffda9d95ae3cea4b792186f4e89542` plus this stage's uncommitted source/tests: six scoped daemon files (`gitlab-merge-requests`, `gitlab-setup`, `gitlab-create-merge-request`, `gitlab-publish`, `gitlab-real-glab`, `git-pull-request`) passed 132 tests, exit 0. Scoped Biome and diff whitespace checks passed, exit 0. Daemon typecheck exits 1 only on existing `test/browser-electron.test.ts` stdin/stdout typing errors. Independent review fixed direct history/publish/account refresh paths, bounded/unterminated-output handling, and same-host account-switch invalidation. The final account-switch regression passed. New cases extend the closest MR suite; distinct discovery/failure/account-switch outcomes need their own cases. Existing no-glab, authentication failure, unknown-origin and GitHub tests remain passing.

Final read-only Flexbe repetition after review again returned GitLab/ready/Create MR with zero explicit registrations, exit 0. The checkout remained clean. Full suite, live desktop UI and Windows remain unchecked. Discovery uses the supported text status format observed in glab 1.117.0; unsupported flags or unrecognized output safely yield no automatic hosts, preserving explicit registration. Each sequential repository read repeats the all-host auth probe, so slow configured hosts can delay reads up to the bounded timeout. Stage implementation is complete on this branch, awaiting parent integration.

**Commit:** `e8528b617` — discover authenticated GitLab hosts through glab (Stage 6 complete on the feature branch; awaiting integration)
