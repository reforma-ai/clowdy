# Worktree setup card and device tools

Feature: CLO-1257. Research: [code map](research/code-map.md), [installers](research/installers.md).

## Outcome

A failed worktree setup says what is wrong and can be fixed from the chat. A device can get the developer tools its projects need with one click.

## Settled with the user

- **Look.** A checklist card: a head with the title and the branch, a row for each step with its state and time, and a foot with the actions and Show log. The failed row has its command and the reason. Once the worktree is ready the card folds into one quiet line that opens to the steps and the log. The separate red error after it goes away when the card already shows the failure.
- **Try again** reruns the setup for the same message, with no duplicate in the chat.
- **Continue anyway** is offered only when the worktree exists with its Git checkout and an init command failed (the folder's setup command or `worktree.init`). It starts the agent there and tells it which step failed. A failed fetch, checkout or file copy has only Try again.
- **Tools.** Node.js with npm (required), Bun, pnpm, Python, uv, ripgrep, jq, Java, Go, Rust, Docker. Git, `gh` and `glab` show in the same list and stay under Source control too.
- **Install** is global for the user's account, not a copy of Clowdy's.
- **Reminders.** A list in Settings for each device, with Install and Ignore. Outside Settings a tool is offered only when something failed because of it.

## Decided from the research

- **macOS and Linux.** Official builds in the home folder, no `sudo`:
  - Bun, pnpm, uv and rustup through their official scripts, with profile editing off where the script has an option.
  - Node.js (latest LTS), ripgrep, jq, Temurin (latest LTS) and Go from official archives, checked against the published SHA-256, unpacked under `~/.local/share/clowdy-tools/<tool>/<version>` with links in `~/.local/bin`.
  - Python through `uv python install --default`, which installs uv first when it is missing.
- **`~/.local/bin`** is already on the search path of the Linux service and of `Discovery`. An existing file there that Clowdy did not make is never replaced.
- **Windows.** winget for every tool, with the existing `wingetInstall`. Some packages ask for admin rights.
- **Docker** has no honest one-click install without admin rights. It uses the package manager plans that Git uses (Homebrew cask, winget, the distribution's package), and says that Docker Desktop has its own license terms. Where that cannot work, the row has only the guide.
- **musl.** Node.js has an official musl build for x64 only. Where no official build fits the machine (glibc older than 2.34 for Node.js 26 included), use the package manager plan, else only the guide.
- **Safety rule.** `apps/daemon/src/github/installers.ts` says no script from the internet is run. That stays true for Git, `gh` and `glab`. The new catalog runs only the fixed official HTTPS addresses in its own table, after a press on Install, in a terminal the user watches. No address or version comes from a project or a request.

## Contracts

### Setup step (stage 1 makes, stage 3 reads)

The `workspace` tool item gets an optional field. `output` keeps the whole log, so older apps draw the item as they do now.

```ts
interface WorkspaceSetupStep {
    id: string;
    kind: 'fetch' | 'worktree' | 'files' | 'command';
    /** The command line of a `command` step. */
    command?: string;
    state: 'pending' | 'running' | 'done' | 'error' | 'skipped';
    startedAt?: number;
    endedAt?: number;
    error?: string;
    /** The program the shell did not find, as typed (`bun`). */
    missingProgram?: string;
}

interface WorkspaceSetupProgress {
    steps: WorkspaceSetupStep[];
    /** Continue anyway is possible. */
    canContinue?: true;
}
```

Command: `chat.retrySetup { chatId, skipFailed?: true }`. It is refused unless the chat is at rest and its last turn failed in the workspace step. `skipFailed` is refused without `canContinue`.

### Device tools (stage 2 makes, stage 3 reads)

```ts
type DeviceToolId = 'node' | 'bun' | 'pnpm' | 'python' | 'uv' | 'ripgrep' | 'jq' | 'java' | 'go' | 'rust' | 'docker' | 'git' | 'gh' | 'glab';

interface DeviceTool {
    id: DeviceToolId;
    name: string;
    /** The programs it brings, to match `missingProgram` (`node`, `npm`, `npx`). */
    programs: string[];
    required?: true;
    installed: boolean;
    version?: string;
    ignored?: true;
    canInstall?: boolean;
    installCommand?: string;
    installGuide: string;
    /** What to know before the press, such as license terms or admin rights. */
    note?: string;
    maintenance?: AgentMaintenance;
}
```

- `GET /v1/tools` answers `{ tools: DeviceTool[] }`.
- `POST /v1/tools/install { tool }` answers at once. Progress is `maintenance`.
- `POST /v1/tools/ignore { tool, ignored }`.
- Event `tools.changed`. All three routes are `ownerOnly` with `since`, and a capability tells the app that the device has them.
- Git, `gh` and `glab` delegate to `GitHubSetupService` and `GitLabSetupService`, so one install has one job wherever it was started.

## Stages

- [x] **1. Setup card with Try again and Continue anyway** (CLO-1258), in `next` since `b3d01913c`
  - Owns `apps/daemon/src/domain/workspaceSetup.ts`, `workspaces.ts` (the step), the retry in `apps/daemon/src/runs` and `commands`, `packages/app/src/stream` and the fixtures of the workspace step.
  - Check: daemon tests for steps, retry with attachments and quotes kept and no duplicate message, continue allowed and refused. App tests for the card. Screenshots of running, failed, failed without continue and finished, light and dark, wide and narrow.
- [x] **2. Find and install device tools in the daemon** (CLO-1259)
  - Owns a new `apps/daemon/src/tools/`, its protocol file, routes and policy, and the search path given to setup commands, terminals and agents.
  - Check: tests for every plan by platform, libc and architecture, checksum mismatch, existing files left alone and path refresh. Real installs in a throwaway home folder on macOS, and in Linux containers (Debian and Alpine) where Docker is available.
- [x] **3. Device tools page and Install on a failed setup** (CLO-1260), after 1 and 2
  - Owns the Settings page, its store and fixtures, and the Install action of the card.
  - Check: app tests, screenshots of the page and of the card with Install, then the whole path on a Linux server.

Stages 1 and 2 run in parallel in their own worktrees. The coordinating chat merges them, settles the shared files (`backendWorkspace.ts`, `events.ts`, `fixtureTransport.ts`, messages), arranges one review of the whole and runs the final checks.

## Commits

- `3ec2fd7ca` name the missing command when a worktree setup fails
- `3a8480545` report worktree setup steps and retry a failed setup
- `3308f3f49` show worktree setup as a checklist card
- `efeb8c4c1` keep a setup retry to its own worktree, from the review
- `721642ce9` keep the card's title on one line
- `7891110b4` to `13d0b2717` find and install the tools in the daemon, with the fixes of the first review
- `4472e6ae8` developer tools page for each device
- `67c8179a1` install a missing tool from the setup card
- `32eaf751b` keep the notices of an install
- `9a5820cc0` equal gaps of the card's actions when they wrap
- `53883797d` real logos and clearer actions on the page
- `c3c16219b` run the login shell of a Git write outside the shared temp folder (CLO-1276)
- `4b251ee87` make installed tools reach the user's own shell, and the second review
- `fd67f8e3f` show the percent of a download without its bar

The fixes of the page review are in the commit "offer the developer tools on this computer and retry only the same failure".

## Checked on Linux

A server built from this branch ran in a throwaway Ubuntu 24.04 arm64 container with systemd, without Bun or Node.js. A project with `bun install` and one with `npm install` failed with the missing program named, the tool was installed, and the retry finished every step with one message in the chat. The app's page, connected to that server, did the same from one press of Install Bun. A normal SSH login found `node`, `npm` and `bun`, and `npm install -g` worked without `sudo`.

Not checked: Windows installs, the Docker install, real x64 hardware, a server behind an older relay, live use with a screen reader.
