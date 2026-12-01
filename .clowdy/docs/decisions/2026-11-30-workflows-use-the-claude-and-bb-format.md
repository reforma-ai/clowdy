# Workflows use the format of Claude Code and BB, run in a sandbox the daemon owns

- Status: accepted
- Date: 2026-11-30
- Decided by: agent (the user asked for the work to be done without questions); one part decided by the user on 2026-12-01 (workers are ordinary threads)
- Scope: How a repeatable multi-agent job is written, run, recorded and continued after a restart (`apps/daemon/src/workflows`, the `clowdy workflow` command and the `workflows` system skill). Not the interface that shows runs.
- Related tasks: CLO-283, CLO-390, CLO-391, CLO-392, CLO-393, CLO-394, CLO-395, CLO-396
- Supersedes: none
- Superseded by: none

## Context
Clowdy had agents that start threads, which is right when the next step depends on the last answer. It had nothing for work whose steps and order are known up front, where each step can be checked by a machine and a restart must not redo what is finished. The Claude Code Workflow tool and BB's workflows plugin turned out to use one format: a JavaScript file with a literal `export const meta` and a few globals. BB adds a sandbox, a database and a replay cache (`.briefback/clo-283-workflows/research/format.md`).

## Options considered
1. A declarative file (YAML or JSON) describing a graph of steps. Against: loops, conditions and fan-out over a computed list need a language in the end, and agents already write JavaScript for the other two tools.
2. A script run by Node or Bun in a child process. Against: nothing stops it from reading files, running commands or calling the network, so a script is as dangerous as an agent and cannot be replayed.
3. The shared JavaScript format in a sandbox of our own (QuickJS compiled to WebAssembly), with the calls recorded by the daemon.
4. Do nothing and let orchestrators do this with threads. Against: a restart loses the plan, and no one counts the calls.

## Decision
Option 3. The format is the shared one, with Clowdy's deviations written down in spec section 3 (no `budget.total`, a JSON Schema subset, `onRestart`, `isolation: 'worktree'`, `role`). A call is identified by the SHA-256 of what it asks (prompt, resolved agent, isolation, schema, protocol version) plus its occurrence among equal ones, not by its position, so the order in which calls finish never changes what is replayed. A restart continues the same run and replays recorded calls; an interrupted call runs again (at least once) with a note to the worker. A worker is an ordinary thread of the chat that started the run.

## Reason
- Fit: agents already know the format and the orchestrator can write it; a script that keeps to the parts the two tools share is not tied to Clowdy.
- Safety: a script has no effects but its agents, so replaying it is sound.
- Reversibility: the engine and the service are separate from the chat machinery behind one `WorkflowHost` interface; a different sandbox or a different worker model replaces one file each.
- Cost: a dependency was added without asking the user (`quickjs-emscripten-core` and the `@jitl/quickjs-singlefile-cjs-release-sync` variant, version 0.32.0, MIT, listed in `THIRD-PARTY-LICENSES.md`). The user can ask to swap it; nothing else depends on it.

## Consequences
- A worker has the user's authority in the folder it works in; parallel writers can overwrite each other unless the script gives them `isolation: 'worktree'`. The skill says so.
- Workers appear as threads of the origin chat; they do not wake it, count against no thread cap and are hidden from `clowdy thread list` unless asked for. The interface that shows runs (BB's run panel is the reference) is a separate task.
- `maxConcurrentAgents` and the other limits are daemon settings (`CLOWDY_WORKFLOW_*`); CLO-401 and CLO-402 make them configurable by the user.
- Cost for the user: an agent uses about four times the tokens of a chat and a multi-agent system about fifteen times (Anthropic's figures). The orchestrate skill tells the orchestrator to say the number of calls before it starts one.
