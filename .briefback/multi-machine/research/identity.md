# What identifies a project, a chat and a task

## Summary

Every daemon has its own SQLite database, `clowdy.db`, in its own data directory (`apps/desktop/AGENTS.md`, Daemon; `apps/daemon/server/README.md`, Where things are). Ids are ULIDs minted in that process. They are not namespaced by machine. Task keys are a counter per project inside that database, so two machines will both have `CLO-1`. Paths, worktrees, terminals and provider state are facts of the machine. The name, the git origin (when git can print one) and most project settings are portable. Nothing in the database stores an origin. The app would match machines by asking each daemon and comparing those strings. There is no second registry to keep, unless someone builds one.

## Ids

`newId` is `prefix_` plus a ULID: 48 bits of time and 80 bits of randomness (`apps/daemon/src/ids.ts`). Prefixes include `prj`, `fld`, `cht`, `tsk`, `run`, `wks`, `trm`, `sts`, `lbl`. Two daemons can mint the same id. At 80 random bits that is not a practical worry for correctness of a single database. It is a routing worry: an id does not say which daemon owns it. A combined list has to carry the machine beside the id.

The database file is one per data directory. Tables are not shared. `projects.id` is the primary key inside that file (`apps/daemon/src/db/migrations.ts`, version 1, still the key after later rebuilds). Chats, tasks and runs reference `project_id` in the same file.

Task numbers are `takeTaskNumber`: `next_task_number` on the project row, unique per `(project_id, number)` (`apps/daemon/src/db/projects.ts`, `apps/daemon/src/db/migrations.ts`). The visible key is `${taskPrefix}-${number}` (`apps/daemon/src/domain/tasks.ts`). `taskPrefix` is derived from the project name at creation, the first three letters or digits, or `PRJ` (`apps/daemon/src/domain/projects.ts`, `deriveTaskPrefix`). It is not unique even inside one daemon: two projects can both be `CAR`. Across daemons the same name produces the same prefix and both counters start at 1.

The event cursor is a sequence inside one daemon (`RootSnapshot.cursor`, `packages/protocol/src/events.ts`). Cursors cannot be compared across daemons.

## What is bound to the machine

Stored as absolute paths, resolved with symlinks (`packages/protocol/src/domain.ts`, `ProjectFolder.path`):

- project folders
- workspace rows: `path`, `branch`, `base` (`apps/daemon/AGENTS.md`, A chat's workspace; table from migration 24)
- a new worktree's path, `<workspacesDir>/<project-slug>/<chat-id8>/<folder-name>` (`domain/workspaces.ts`, `workspaceLayout`). `CLOWDY_WORKSPACES_DIR` defaults to `~/Clowdy/workspaces` on that machine
- the personal space folder, one per daemon, created at first start, not renameable (`domain.ts`, `Project.personal`; `CLOWDY_PERSONAL_DIR`)
- terminal sessions, held in a `Map` in the daemon process, not in the database (`apps/daemon/src/terminals/service.ts`). A daemon restart drops them
- provider path, sign-in, usage and sealed environment values in that daemon's `agents.json` (`apps/daemon/src/engine/acp/registry.ts`, `secretBox.ts`). Sign-in is "the login of the agent on this machine" (`packages/protocol/src/agents.ts`, `AgentSignIn`)
- `power.json` sleep mode (`apps/daemon/src/power.ts`), about that computer
- the file watcher, one `fs.watch` per folder (`apps/daemon/src/fs/watcher.ts`)
- `RootSnapshot.home`, used to draw `~`

`GET /v1/projects/info` adds, and does not store, `remoteUrl` from `git remote get-url origin` (`apps/daemon/src/domain/projects.ts`, `projectsInfo`). Absent when the folder is missing, is not a repository, or has no `origin`.

## What can move

Portable in the sense that another machine could hold the same values, not that anything copies them today:

- project name, task prefix, icon, engine, chat mode, model, effort (`ProjectSettings` in `domain.ts`)
- folder settings: display name, `baseBranch`, setup files and command (`FolderSettings`). The setup command runs on the machine that makes the worktree
- chat title, mode, engine, model. Not the folder path or the workspace path
- task title, description, status name. The key's number is local. Comments live in that daemon's `task_comments`
- the branch prefix, pull-request attribution, delegation and thread limits in `app_settings` (`apps/daemon/src/db/appSettings.ts`)
- which skills are disabled, in `skills.json` (`apps/daemon/src/skills/settings.ts`). The skill files themselves are on that machine (`CLOWDY_SYSTEM_SKILLS_DIR`, `CLOWDY_USER_SKILLS_DIRS`)

A folder may belong to more than one project (`domain.ts`). `getProjectByFolders` finds a project whose folder set is exactly a set of paths (`apps/daemon/src/db/projects.ts`). Identity inside one daemon is the path set, not the origin.

## Matching across machines without a second source of truth

Each daemon already has the rows. The app can ask each connected daemon for `RootSnapshot.projects` and `projectsInfo`, and group folders whose `remoteUrl` normalizes to the same repository. The grouped view lives in the window. When the laptop is closed the servers do not need it. Putting the registry in the Mac's daemon would make the Mac the authority for projects it does not store, and that view would be wrong the moment a server created a project while the laptop was shut.

There is no normalizer in the code. `remoteUrl` is git's string as printed (`domain.ts`: `` `git@github.com:acme/app.git` ``). These are the same repository and different strings today:

- `git@github.com:acme/app.git` and `https://github.com/acme/app.git`
- a trailing `.git` or not
- host case, and an SSH alias from that machine's `~/.ssh/config` (the tunnel already honors the person's SSH config; `get-url` on the server returns whatever that account's git has stored)

`git remote get-url` applies `insteadOf` (`apps/daemon/src/git/pullRequest.ts` says so for the push url). Two machines with different `insteadOf` rules can print different strings for one remote. A match that trusts the raw string will miss. A match that over-normalizes can join two forks.

A repository with no `origin` cannot be matched. It stays a project of that machine. The personal space is one per daemon and is not a repository (`domain.ts`). Cloning it onto a server would invent a second personal space, not extend the first.

A project with two folders that have two origins is two matches. Grouping by "the project's main folder origin" hides the other folder. Grouping by every folder can show one repository under two projects. That choice is the largest unknown in [index.md](index.md).

## Suggested grain

Match folders, not project rows. A folder with a normalized origin joins the group of that origin. A folder without one stays listed under its machine. The project name and settings shown for a group need a rule when the two daemons disagree (different names, different icons, different `maxParallelRuns`). `maxParallelRuns` is about that machine's capacity (`ProjectSettings`). The name and icon are the person's.

Do not copy ids across daemons. The server mints its own `prj_` and `fld_` when the folder appears there. The app remembers the pair `(environment id, project id)` for as long as the view is on screen, and looks the folder up again by origin next time.

## Assumptions and limits

Normalization was not prototyped against real remotes. `insteadOf`, GitHub SSH aliases and `ssh://` versus `git@` were not enumerated from git's documentation in this pass. Multi-folder behavior is from the types and `projectsInfo`, not from a fixture run. Whether `next_task_number` survived every later migration was checked only by `takeTaskNumber` still updating that column.
