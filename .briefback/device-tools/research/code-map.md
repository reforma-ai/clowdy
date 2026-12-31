# Device tools: current code

Checked on 2026-12-31 at `3ec2fd7ca`.

## Trigger

A new worktree on a Linux server failed with `The worktree init command failed with exit code 127`. `.clowdy/config.json` runs `bun install`, and the host had no `bun` for the account. The log had `sh: 1: bun: not found`, the error did not. `3ec2fd7ca` names the missing command in the error.

## Settled with the user

- Tools: Node.js and npm (required), Bun, pnpm, Python, uv, ripgrep, jq, Java, Go, Rust, Docker, plus Git, `gh` and `glab` shown in the same place (Source control keeps its cards).
- Install globally for the user: official builds in the home folder where possible, else the package manager.
- A list in Settings per device with Install and Ignore. Outside Settings, a tool is offered only when something fails because of it: Install on the error, then Try again.

## What exists

| Part | Where |
| --- | --- |
| Package manager plans (brew, winget, apt, dnf, pacman, zypper, apk; `sudo` unless root) | `apps/daemon/src/github/installers.ts` |
| Install job in a watched terminal, progress, timeout, `canInstall` and `installCommand` | `apps/daemon/src/github/setup.ts` (`GitHubSetupService`), `apps/daemon/src/gitlab/setup.ts` |
| Change events | `apps/daemon/src/github/announce.ts`, `packages/protocol/src/events.ts` |
| Routes and the policy each needs (`ownerOnly`, `since`) | `apps/daemon/src/http/routes.ts`, `packages/protocol/src/backendWorkspace.ts` |
| Clowdy's private Node.js, visible to managed agents only | `apps/daemon/src/providers/node-runtime.ts`, `apps/daemon/src/engine/acp/registry.ts` |
| Card with Install, guide and Check again | `packages/app/src/features/settings/github/ToolCard.tsx`, `packages/app/src/features/settings/providers/InstallActions.tsx` |
| Store pattern, per daemon session | `packages/app/src/stores/GitLabStore.ts`, `packages/app/src/stores/DaemonSession.ts` |
| Settings pages | `packages/app/src/features/settings/SettingsWindow.tsx` |
| Failed setup: tool item of the run's stream, then `WorkspaceError` fails the turn; the next message runs only the setup again | `apps/daemon/src/domain/workspaces.ts` (`prepareWorkspace`), `apps/daemon/src/domain/workspaceSetup.ts` |

## Constraints

- `setupEnvironment` passes the daemon's own `PATH`. On Linux that is the fixed list of `servicePath` (`apps/daemon/server/unit.ts`), which has `~/.local/bin`, `~/.bun/bin` and `~/.cargo/bin` but no folder for Go, a JDK, pnpm or a home-folder Node.js. A tool installed elsewhere stays invisible until the search path includes its folder.
- `Discovery.dirs()` reads the login shell's `PATH` once. An install has to refresh it.
- `installers.ts` states that no script from the internet is run. Bun, uv and rustup need an official script or archive, so this feature changes that rule for its own tools and must say so.
- The failure reaches the app as text only. An Install button needs the missing program as data, which older apps and devices must be able to ignore.
