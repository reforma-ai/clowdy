# Repository-scoped GitHub access

Research snapshot: 2026-12-07. Question: can Clowdy connect only to repositories the user authorizes, rather than use an account-wide GitHub CLI login? This covers the desktop app and local or remote daemon, the GitHub API and Git transport, and the distinction between acting as the user and as a bot. It does not redesign provider authentication.

## Summary

A **GitHub App with a user access token** fits a local-first desktop client best. The user installs Clowdy's app on chosen repositories and authorizes it to act on their behalf. GitHub—not Clowdy's UI—enforces the intersection of app permissions, installed repositories and user permissions. Native device authorization and refresh can work without a private key or hosted Clowdy token service. Both GitHub API and HTTPS Git accept this credential. PRs are attributable to the user via the app.

If a separate bot identity or unattended operation is important, use a GitHub App installation token instead. It lasts one hour and can be narrowed to an individual repository and lesser permissions. A shared Clowdy App private key must never be distributed with the client; a token service or a separately registered self-hosted App is necessary. Bot permissions do not follow the signed-in user's membership automatically.

A fine-grained personal access token is a useful self-hosted/manual alternative with selected repositories, an expiry date and explicit permissions. It has significant limitations for outside collaborators, multiple resource owners and check-run APIs. An ordinary OAuth app or a new wrapper around the existing gh login is not a solution to broad GitHub access.

Changing Clowdy's GitHub credential does **not** isolate an agent that can also run the user's existing SSH agent, Git credentials, or gh CLI. Scoped credentials and process isolation are separate protection boundaries.

## Related tracker work

- CLO-585 — GitHub setup in Settings, currently Review; custom OAuth explicitly excluded from its scope.
- CLO-361 — GitHub pull requests without mandatory local tools, To do, under CLO-356 (cross-host Git workflows).
- CLO-584 — publishing a repository to GitHub, currently Review; its repository-creation permission is a distinct concern.
- Searches for `GitHub App`, `OAuth` and `repository access` found no dedicated repository-scoped GitHub authentication task. This research creates none.

## Details

- [Current Clowdy behavior and integration boundaries](current.md)
- [GitHub credential choices and security trade-offs](options.md)

## Coverage and open questions

Read-only inspection of code at `fa52415ef` and current official documentation. No real sign-in, token access, GitHub writes, credential extraction or remote session attempted. The published permission requirements need validation with test repositories, especially GraphQL checks, fork PRs, workflow edits, and new repository publication. The product choices that remain are whether an operation should carry the user's or bot's identity, whether Clowdy may operate a token service, and whether the goal is only narrowing Clowdy's app credential or also restricting independent agent tools. No implementation or plan is proposed as settled.
