# Repository-scoped GitHub access

**Goal:** Keep native Git and GitHub CLI as the default; offer explicit, contextual GitHub App access as an optional mode.
**Task:** CLO-635

## Decisions

- GitHub App user tokens via device flow; no hosted token issuer or bot identity.
- Public registration: https://github.com/apps/clowdy-app; App ID 6104719; Client ID Iv23livgSfoXF0jxoELy. No client secret or private key required.
- Request access when a GitHub repository is encountered; previous grants remain available. GitHub controls installation selection and organization approvals.
- Revised 2026-12-07: native Git and gh are the default. The GitHub App is explicit per-repository opt-in; App mode never falls back to native credentials. Preserve native Git for non-GitHub hosts and local operations.
- No agent-shell credential isolation in this scope.

## Stage 1 — Authorization foundation

- [x] Complete
  - [x] Device authorization, refresh and revocation lifecycle with explicit daemon ownership; secure credential storage, no credentials in logs or agent environment.
  - [x] Repository discovery and access checks through installation APIs; distinguish login, grant, and unavailable states; GitHub does not expose pending approval in this flow.
  - [x] Tests for success, cancellation, expiration, refresh, denied repository and concurrent requests.

**Read:** research/current.md and research/options.md.
**Owns:** new daemon GitHub App authorization modules and their tests.
**Done when:** mocked GitHub device flow and access check pass without gh; real registration smoke test remains for integration.
**Checks:** 18 mocked tests, 72 assertions, daemon typecheck and scoped Biome passed; Windows runtime and live GitHub remain unverified.
**Commit:** Authorization foundation (this commit).

## Stage 2 — API and Git transport

**Depends on:** Stage 1.
- [x] Complete
  - [x] Replace gh calls for PRs, checks and publish; handle repository creation as a separate explicit grant.
  - [x] Use repository-aware HTTPS credentials for GitHub read/write operations; prevent fallback or credential disclosure; preserve non-GitHub behavior.
  - [x] Focused regression tests, including denied repositories and effective remote URL validation.

**Read:** apps/daemon/src/git/{pullRequest,createPullRequest,publish,remote,clone,branchMerge,writeEnv,githubRemote}.ts.
**Done when:** all built-in GitHub source control operations use authorized credentials, fail closed when missing and never invoke gh.
**Checks:** Independent transport re-review passed; parent reran 73 focused daemon tests (320 assertions, exit 0). See research/stage2-contract.md. Live GitHub, Windows transport, custom refspec and submodule behavior remain limitations.
**Commit:** Integrated GitHub App migration (this commit).

## Stage 3 — Contextual desktop access

**Depends on:** Stage 1 and Stage 2.
- [ ] Complete
  - [x] Detect repository access and show Grant GitHub access at relevant context, including adding another folder.
  - [x] Device authorization and installation/manage access flow, recheck after return; settings management, disconnect and denied states.
  - [x] Remove GitHub CLI installation/sign-in UI, routes and fixtures; preserve Git installation and non-GitHub UX.

**Done when:** a second repository can be authorized independently without losing the first and the UI reflects pending or denied permissions.
**Checks:** See research/stage3-cleanup-checks.md. Focused desktop tests have one branch-history failure and desktop typecheck has two unrelated errors; live UI verification remains open.
**Commit:** Integrated GitHub App migration (this commit).

## Stage 4 — Integrated verification

**Depends on:** Stage 3.
- [ ] Complete
  - [ ] Test on granted and ungranted GitHub test repositories with local and remote daemon; verify actual token refresh/revocation, PR and check reads, clone and push.
  - [ ] Review credential boundaries and error behavior independently. Document unverified conditions and migration behavior.

**Done when:** integrated user flow and focused checks pass; review and commit verified.
**Commits:** None yet.

## Stage 3b — Native default and optional GitHub App

**Task:** CLO-637
**Depends on:** GitHub App transport and contextual UI.
**Revised decision:** Native Git and gh are the default again. A user can explicitly select GitHub App mode for a specific canonical repository, or return to the default. Existing grants must not auto-select App mode. GitHub authorization and organization policies apply; no credential extraction or silent fallback between modes. The prior App-only migration is retained as the optional integration.

- [x] Complete
  - [x] Persist mode per canonical repository on the daemon, with explicit opt-in to App. Fail closed on ambiguous remotes and never transfer a preference to a different repository.
  - [x] Restore default native Git and gh PR, CI and publish operations; preserve App transport and API for opted-in repositories.
  - [x] Restore gh setup/install/login and expose optional App setup/selection/reversal in contextual UI.
  - [x] Verify native default, optional App, persistence, switch back, scope checks, non-GitHub behavior, and focused tests; independently review and commit.

**Done when:** Native Git and gh work without registering an App or requesting installation, and an explicitly opted-in repository uses only App authorization without fallback.
**Checks:** Parent reran 97 daemon tests (361 assertions, exit 0) and 34 desktop tests (exit 0). Independent review passed, including restored missing-gh UI in hidden fixtures and cache invalidation across mode changes. Desktop broader checks retain one branch-history failure and two type errors. Live GitHub, Windows and remote host flows are unverified. Two early fixture runs may have performed live read-only gh account requests; fixture isolation was corrected. No live writes or credential values observed.
**Commit:** Native default and optional App integration (this commit).
