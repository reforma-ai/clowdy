# Tasks, threads and the clowdy command

## Summary

Tasks, chats and threads are rows in one daemon's database. The `clowdy` command in an agent session talks only to the daemon that started that agent. A thread is a child chat in that same database, and its agent runs on that same machine. One project with chats on two daemons is two task boards, two chat trees and two key sequences. The window can show both. An agent on one machine cannot see the other board, and `clowdy thread spawn` cannot start a chat on the other machine.

## Tasks

A task belongs to one `project_id` (`apps/daemon/src/db/migrations.ts`). The key the person sees is the project's prefix plus a number from `takeTaskNumber` (`apps/daemon/src/db/projects.ts`). `CLO-12` on this Mac and `CLO-12` on a server are different rows. `findTaskByKey` looks up the key inside the project of the daemon it was asked (`apps/daemon/src/domain/tasks.ts`).

The board in the snapshot is `listTasks` for that project on that daemon (`apps/daemon/AGENTS.md`, The task model). `clowdy task list` is the same read, paged, for the caller's project. Comments, labels, dependencies, archive and locations are tables in the same file. A dependency is another task id in that database. A task on the Mac cannot depend on a task that exists only on the server.

`Chat.folderId` and task references (`folderId` + path) use folder ids of that project. A reference stored on the Mac points at the Mac's path. The same relative path on the server is a different `fld_` id.

Runs are tied to tasks in the same database (`RunTaskLink`). One active run per task unless `force` (`apps/daemon/AGENTS.md`). Two daemons do not know about each other's runs, so both can have an active run on "the same" key.

The prompt tells the agent the project facts and `task keys ${project.taskPrefix}-<number>` (`apps/daemon/src/runs/prompts.ts`). It does not say that another machine has another sequence.

## Threads

`ThreadService.spawn` inserts a chat whose `parentChatId` is the caller's chat, in the same store transaction (`apps/daemon/src/runs/threads.ts`). The child runs in the parent's worktree unless `worktree` asks for a new one or `cwd` points at a folder. Both the worktree and `cwd` are on that machine. Depth, active count and lifetime count are columns and limits of that daemon (`readThreadLimits` in `appSettings.ts`, also overridable by `CLOWDY_MAX_THREAD_DEPTH` and the related variables in `apps/daemon/AGENTS.md`).

When the child stops, `ThreadNotices` delivers a message to the parent chat on that daemon (`apps/daemon/src/runs/notices.ts`, named in the daemon guide). The parent is told to wait for that message and not to poll (`prompts.ts`). A parent on the Mac never receives a notice from a thread that ran on the server, because the notice is a chat message in the server's database, and the parent's session is attached to the Mac's daemon.

`clowdy chat read` reads a chat in the caller's project only (`apps/daemon/AGENTS.md`, Reading a chat mention). A chat id from the other daemon is "missing", the same as a wrong id.

`clowdy thread tell` writes to a chat id on the same daemon. The id of a chat on the other machine will not resolve.

Native sub-agents are child runs inside the parent's engine session (`apps/daemon/src/runs/native.ts`). They are not threads and they do not cross machines either. They are listed here so a later design does not treat them as the cross-machine tool. They share the parent's process on the parent's machine.

## The command the agent runs

`withCli` puts `CLOWDY_CLI_URL` and `CLOWDY_CLI_AUTH` into the agent environment, pointed at the daemon that launched the session (`apps/daemon/src/engine/acp/env.ts`). The shim in that daemon's data directory runs `clowdy.ts` with that daemon's Bun (`apps/daemon/src/cli/shim.ts`). `clowdy.ts` refuses to start when those two variables are unset. A shell in a sandbox that blocks loopback gets `EPERM` and is told to run the command outside the sandbox (`clowdy.ts`).

There is no flag for "talk to the other daemon". The credential is the session's. Giving a Mac agent the server's token would make every `clowdy task` call hit the server's board while the chat the person is looking at is the Mac's, or the reverse. That is a worse split than two visible boards.

Workflow workers are also threads of the chat that started the run, marked so the parent is not notified per worker (`domain.ts`, `workflowRunId`). They stay on the daemon that started the workflow.

## What the person would see

If the window unions chats for one origin and does nothing else:

- The chat list shows Mac chats and server chats. Their ids do not collide in practice (ULIDs), but the list code keys by chat id alone (`RootStore` and the project snapshot). Two daemons must be keyed by machine plus id.
- The task list shows two `CLO-12`s unless the row carries the machine. Mentions in a Mac chat (`CLO-12`) open the Mac's task. The same text in a server chat opens the server's task. A combined board that opens "the" `CLO-12` will open the wrong one half the time.
- An orchestrator on the Mac that spawns a thread stays on the Mac, even if the person wanted the heavy work on the server. The way to get a server agent is to create the chat on the server, not to spawn a thread from a Mac chat.
- Autopilot's "your tasks are still open" nudge (`apps/daemon/src/runs/autopilot.ts`) sees only the tasks linked on that daemon.
- A task location (`task_locations`: `chat_id`, `path`, optional `pr_url`; `apps/daemon/src/db/taskLocations.ts`) points at a chat and a path this daemon stored. A path on the other machine is not a checkout this daemon can see.

## A boundary that keeps the first stages honest

Until a later decision merges boards, a chat and the tasks it creates stay on the daemon where the chat was created. The window labels them with the machine. `clowdy task` and `clowdy thread` keep talking to the daemon of the session. An agent that needs the other machine's board is the wrong agent: the person starts or continues the chat on that machine.

Merging the boards is a different product. It needs a shared key space, or keys that include the machine, and a story for dependencies, archive and "one active run". None of that exists in the schema. It should not be implied by putting both lists in one scroll view without a machine on each row.

## Assumptions and limits

`notices.ts` and `autopilot.ts` were not read line by line. Notice delivery and the nudge are taken from `apps/daemon/AGENTS.md` and the spawn comment in `threads.ts`. Workflow runs were not traced past `workflowRunId` on `Chat`. The CLI's HTTP client was not read past the URL check in `clowdy.ts`.
