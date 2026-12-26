# Cloning and Git access

`packages/app/src/shell/CloneRepositoryForm.tsx` previews the exact clone path through `getGitCloneTarget`. `apps/daemon/src/config.ts` defaults the parent to `~/Clowdy/projects` and supports `CLOWDY_PROJECTS_DIR`. `CloneJob` in `packages/app/src/shell/cloneJob.ts` wraps the cancellable daemon clone and progress. Reuse the preview for selected repositories and preserve any discovered checkout's actual path.

The worker's Space ensure API provisions into its managed workspace tree and accepts selected cloud folder IDs. It does not provide the chosen local destination. Local setup can use the existing desktop clone and bind its resulting path to the existing cloud folder ID. `SpaceFoldersEditor.addFolders` alters the Space folder list and can publish metadata upstream. The mapping now stored in `WorkerStore` is the appropriate local state.

Give each clone its own outcome. The daemon already checks for conflicting destinations and cleans up failed or cancelled clones. Let a failed row offer retry or Locate while successful bindings remain usable. Show the selected folders and their destinations before starting clones.

## Dependencies and failure recovery

Git is required to clone. The existing Source control settings offer install actions for Git, `gh`, and `glab`, according to machine support. Reuse Install Git when Git is missing and offer host-specific sign-in when useful. A public repo, an existing HTTPS credential helper, or an SSH key can let ordinary Git clone without `gh` or `glab`. SSH key and host verification failures have separate remedies. The GitHub App route already offers account and repository access actions.

The GitHub and GitLab CLI sign-in flows can configure HTTPS Git credentials. The relevant host matters for self-managed GitLab. Consulted December 25, 2026. [GitHub CLI credential helper](https://cli.github.com/manual/gh_auth_setup-git), [GitLab CLI authentication](https://docs.gitlab.com/cli/authentication/).

Relevant owners are `apps/daemon/src/git/clone.ts` for clone failures, `apps/daemon/src/github/setup.ts` and `apps/daemon/src/gitlab/setup.ts` for install and sign-in, and `packages/app/src/features/settings/github/` and `packages/app/src/features/settings/gitlab/` for existing settings actions. A nonexistent repository and restricted access can produce the same server response, so a generic clone failure does not establish that credentials are invalid.
