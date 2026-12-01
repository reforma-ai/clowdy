# Check: durable multi-agent workflows with a real agent

- Result: passed with limits
- Date: 2026-12-01
- Tasks: CLO-283, CLO-396
- State checked: branch `kachurun/durable-agent-workflows` at `3bd15c56` (the merge of `next` and of the workflow skills; the only uncommitted changes were these documents). The review fixes of the wiring (`f4d8c41e`, `11f913f0`) and a refusal of a swapped script link came after it, macOS 26.4, Bun 1.4.4, Claude Code through `@agentclientprotocol/claude-agent-acp` 0.109.0, model `haiku` for the origin chats and the workers

## What was run
A throwaway daemon from the worktree with its own `CLOWDY_DATA_DIR`, port, personal, projects and workspaces folders and an empty user-skills folder (`CLOWDY_ENGINE=claude`), a scratch git repository as the project, commands over `POST /v1/commands`. Each origin chat is a real Claude Code chat in autopilot that was told to run one `clowdy workflow run --script-file -` command with the script given, and to stop. Nothing was typed into a worker by hand.

| Step | What happened | Result |
| --- | --- | --- |
| 1 Real run | `two-step`: a call answers `ALPHA`, a second call is told to answer `ALPHA-BETA` from the first answer | `wfr_01M8RY18A4GKHGR3393VN938YA` succeeded in 5.5 s with `{"first":"ALPHA","second":"ALPHA-BETA"}`; 2 calls, 1 attempt each; the origin ran the command, answered the run id and then got exactly one message from the daemon ("succeeded after 5s. Calls: 2 (2 live, 0 replayed, 0 failed)") that woke it; the two workers were chats with `parentChatId` set to the origin, `workflowRunId` and `workflowCall` set, mode autopilot |
| 2 Real restart | `restart-check`: a quick call, then a call whose worker runs `echo started >> marker.log && sleep 40 && echo finished >> marker.log`. With call 0 `succeeded` and call 1 `running` (the marker said `started`), the daemon was killed with `kill -KILL` at 13:53:42 and started again with the same data folder at 13:53:49 | `wfr_01M8RY3GBJ1WFBFBWE7NFA0MEY`: `recoveries` 1; call 0 stayed `succeeded` with 1 attempt (not asked again); call 1 got attempt 2 in a new worker chat (the interrupted attempt's chat stayed as history); the second worker read the marker, saw `started` without `finished`, and ran only the rest, which is the at-least-once rule working; the run succeeded with `{"first":"ALPHA","second":"ALPHA-SLEPT"}` after 1 m 18 s; the origin got exactly one message ("Calls: 2 (1 live, 1 replayed, 0 failed)"). Every agent process of the killed daemon (the adapter, `claude`, the shell, `sleep 40`) was gone 3 s after the kill |
| 3 Real stop | `stop-check`: one call whose worker runs `sleep 303` (the harness moved it to the background). A second message told the origin to run `clowdy workflow stop <run>` | The command printed `{"state":"cancelled","changed":true,"message":"The run was cancelled"}`; the run is `cancelled` (`Cancelled`), its call is `cancelled`, the worker's run is `cancelled`; no process of the scratch daemon was left, `sleep 303` included; the origin got one message ("cancelled after 27s") |
| 4 Structured, parallel, worktree | `schema-and-worktree`: three `parallel` calls with a `schema` (`word`), then a writer with `isolation: 'worktree'` and a `schema` (`folder`) that creates `notes.txt` | `wfr_01M8RY916F5JK9731K3BF4FGHN` succeeded in 21.5 s with `{"words":["red","green","blue"],"folder":"/tmp/clo283-real/workspaces/scratch/25X266V2/proj"}`; each answer arrived through `workflow_result`; the writer worked in a managed worktree on `clowdy/writer`, `notes.txt` is there and the project folder is untouched |
| 5 Shutdown | `SIGTERM` to the scratch daemon after the runs | exited; no process left |

The rows of the scratch database agree (`workflow_runs`: states `succeeded`, `succeeded`, `cancelled`, `succeeded`, notice `delivered` for all; `workflow_calls`: attempts 1 except call 1 of the restart run, 2).

## Gates
Run on the final tree, branch `kachurun/durable-agent-workflows` at `b4ad2a4b`, nothing uncommitted, the machine otherwise idle.

| Command | Result |
| --- | --- |
| `bun test --timeout 20000` in `apps/daemon` | exit 0: 3715 pass, 9 skip, 0 fail in 803 s, 129 files |
| `bun run typecheck` in `apps/daemon`, `apps/desktop`, `packages/system-skills` | exit 0 each |
| `bun run lint` at the root, in `apps/daemon` and `apps/desktop` | exit 0 each |
| `bun run test` in `packages/system-skills` | exit 0 (3 skills OK) |
| `bunx vitest run src/renderer/features/chats src/renderer/stream` in `apps/desktop` (run before the last review fixes, which touch no desktop file) | 3 failures in `ChatView.test.tsx`, which fail the same on `next` alone (`0ac56cf3`, checked in a clean worktree); the rest pass, among them the new transcript test for a workflow message |

An earlier whole-suite run on the merged tree, with three other jobs on the machine, ended with 4 failures that ran 20 s to 460 s and passed when rerun alone (105 pass, 0 fail in 20 s): the load, not the code.

## Known limits
- Windows and Linux were not run. The QuickJS WebAssembly is a string inside the bundled `main.js` (`test/bundle.test.ts` runs the bundle with a scripted agent), but the packaged app and the Linux server package were not started with a real agent.
- Only Claude Code workers were real. Codex and Cursor workers, their `workflow_result` path and their sandboxes were not run (Codex's shell cannot reach the loopback by default: see the threads check).
- A transient failure and its retry at 5 s and 20 s, a real `--resume`, concurrency above the cap and a graceful shutdown in the middle of a run were checked only in tests with a script.
- The restart was a hard kill. A kill between the creation of a worker chat and the store of its id can leave a worker chat with no call (recorded in the plan as an accepted risk).
- The origin chats were told the exact command. Whether an orchestrator chooses a workflow by itself from the `orchestrate` skill was checked only by a fresh sub-agent reading the text, not by a real chat.
- The run lines in the app (no interface exists yet) were not looked at.

## Verdict
The mechanics work with a real agent: a run, a restart in the middle that replays the finished call and runs the interrupted one again, a stop that leaves no process, structured results and a writer in its own worktree. The limits above are open.
