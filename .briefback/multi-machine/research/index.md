# One project, a chat on any machine

Question: what has to change so a person opens a project, starts a chat in it, and picks This Mac or one of their Linux servers, without a separate world per machine. Direction B is settled: the chat's worktree is on the chosen machine and the agent runs there. This is a map of the current code, not a plan and not a design.

Read against commit `9ddf4d861` on `kachurun/several-machines-in-one-app-research`. No daemon was started, no server was contacted, and the app was not run.

## Recommended model

Keep a daemon on every machine. A server's chats keep running when the laptop is closed, which is what the Linux service is for (`apps/daemon/server/README.md`). The desktop holds a connection to each reachable daemon at once. Each daemon stays the authority for its own database, files, runs, terminals and git. The project list is a view the app builds: it asks every connected daemon and groups folders that share a normalized `origin`. Creating a chat names a machine. That machine's daemon clones the repository when the folder is not there, makes the worktree, and runs the agent.

A Mac daemon that drives the server over ssh (one brain) is the wrong shape. Git, files, search, watchers, terminals, worktrees and attachments all assume the daemon's own disk (`apps/daemon/AGENTS.md`, Layout). The chats, tasks and runs live in that daemon's `clowdy.db`. When the Mac sleeps, that process sleeps with it, and a server chat stops. The remote work already refused that: the local daemon keeps running while a remote one is in use, and the remote one is a full daemon (`apps/desktop/AGENTS.md`, Remote environments).

## Largest unknown

A project is not an origin. It is an ordered list of folders, and a folder may sit in more than one project (`packages/protocol/src/domain.ts`, `Project.folders`). `origin` is computed when the projects page asks, and only for a folder that exists (`apps/daemon/src/domain/projects.ts`, `projectsInfo`). A project with several repositories, a repository with no remote, and the personal space have nothing stable to match across machines. The union falls apart until that case has a rule. See [identity.md](identity.md).

## Stages

Each stage leaves the app usable. Detail, files and risk: [stages.md](stages.md).

1. A second daemon stays connected while This Mac remains the window you work in, and its projects and chats are listed read-only.
2. Folders that share a normalized origin are grouped in that list. Still read-only on the other machine.
3. A new chat can be created on a machine that already has the folder.
4. That machine clones the repository when it does not have it, then the chat is created there.
5. One machine can be offline or on another protocol without blanking the rest of the window.
6. Preferences the person sets once are applied to each daemon. Paths, keys, sign-in and usage stay on the machine.
7. Chats, tasks and notifications say which machine they belong to, so two boards are not shown as one.
8. A server chat can be used (files, terminal, changes) while This Mac stays connected.

## Pages

- [binding.md](binding.md) — where the app is one daemon, and what N connections change
- [identity.md](identity.md) — ids, what is machine-bound, how a project could be matched
- [creation.md](creation.md) — creating a chat, clone, offline, protocol
- [tasks-and-threads.md](tasks-and-threads.md) — tasks, threads, the `clowdy` command
- [settings.md](settings.md) — machine facts and the person's preferences
- [ui.md](ui.md) — surfaces a machine picker, a badge and an offline machine touch
- [stages.md](stages.md) — the eight stages

## Open questions the code cannot settle

These are product choices. Recommendations are in the report to the parent and repeated at the end of [stages.md](stages.md).

- What a project with no single origin is in the combined list.
- Whether the task board is one list or one per machine.
- Which preferences are set once, and which stay on the machine (setup command and sleep policy sit on the line).
- Whether an offline machine shows its last list or disappears.
- Whose git credentials clone on a server.

## Coverage

Read: `AGENTS.md`, `apps/desktop/AGENTS.md` (Remote environments, Daemon), `apps/daemon/AGENTS.md` (environment, layout, workspace, threads, as far as the file's own sections), `apps/daemon/server/README.md`, `.briefback/clo-280-remote-linux/` (`plan.md` was not re-read line by line; the research index and the desktop guide, which cite it, were), `.briefback/agent-factory/research/remote.md`, and the source named on each page.

Not read or not run: a live daemon, a Linux host, the packaged app, Windows paths, the file-manager package, every provider module, attachment bytes end to end, OTA of a remote daemon past the files named in the desktop guide (`updateProbe.ts` exists and was not read), and every `localStorage` key outside the preference modules named in [settings.md](settings.md).

## Where older notes disagree with the code

`.briefback/agent-factory/research/remote.md` (snapshot 2026-11-28) says the desktop has no SSH connection manager. `apps/desktop/src/main/remote/` is that manager now. The code wins.

`.briefback/clo-280-remote-linux/research/index.md` leaves "how many remote environments can be active" open. `RemoteService` keeps one `#connection` and the store keeps one `activeId` (`apps/desktop/src/main/remote/service.ts`, `apps/desktop/src/shared/remote.ts`). One.

`apps/daemon/src/db/appSettings.ts` says the daemon is the authority for every device connected to it. That is true for clients of one daemon. It says nothing about two daemons.
