# Workflow script formats: Claude Code and BB

Snapshot: 2026-11-30. Sources read: Claude Code's `Workflow` tool reference (the `workflow-authoring` skill shipped with the harness) and BB's `plugins/workflows` (clone of `get-bb/bb` at `2729578`, MIT, read only, nothing run). This page answers the first question of CLO-283: which format do they use, and are they the same.

## Answer

They are the same format. BB's workflow plugin says its input "follows the native Claude source modes", and its authoring reference is the Claude reference with `bb_workflow_run` in place of `Workflow`. A workflow is one JavaScript file, not a YAML or JSON graph:

- It starts with `export const meta = {...}`, a pure literal (no variables, calls, spreads or template strings). Required `name` and `description`; optional `whenToUse`, `phases` (an ordered list of `{ title, detail? }`). BB adds `inputSchema` and `outputSchema`, and Claude lets a phase carry a `model`.
- The body is an async function body: `await` works at top level and `return` gives the result of the run. It is plain JavaScript, not TypeScript.
- It sees a small set of globals and nothing else: `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget`, `workflow`. There is no filesystem, shell, network, import, clock (`Date`) or randomness (`Math.random`): they would make a replay differ from the first run.
- The script is the coordinator only. The work is done by agents the script starts; they keep their normal tools and permissions. Restricting the script does not restrict the agents.

## The script API

| Global | Meaning | Notes |
| --- | --- | --- |
| `agent(prompt, opts?)` | Start one worker agent, wait for its final answer. Without `schema` it returns the final text; with `schema` the worker must submit a value that validates, and `agent` returns that value. | Returns `null` (Claude) when the user skips it or it dies; BB throws after provider retries, which `parallel`/`pipeline` turn into `null`. |
| `pipeline(items, ...stages)` | Each item flows through all stages on its own, with no barrier between stages. Each stage gets `(previous, item, index)`. A stage that throws turns its item into `null` and skips its remaining stages. | The default for multi-stage work. |
| `parallel(thunks)` | Runs the thunks at once and waits for all. A thunk that throws becomes `null`. | A barrier: use it only when the next step needs every result. |
| `phase(title)` | Groups the agent calls that follow. | Titles match `meta.phases` exactly. A call's own `opts.phase` does not move the current phase. |
| `log(message)` | A progress line for the user. | Use it to say what a bound left out. |
| `args` | The JSON value the run was started with. | Replaces `Date.now()`, randomness and side files. |
| `budget` | Claude: the turn's token target (`total`, `spent()`, `remaining()`). BB: `budget()` returns the run's agent-call and concurrency limits. | The two differ: not portable. |
| `workflow(nameOrRef, args?)` | Run another workflow inline and return its result. | One level of nesting; the child shares the parent's concurrency, call count, abort and budget. |

`agent` options. Claude: `label`, `phase`, `schema`, `model`, `effort`, `isolation: 'worktree'`, `agentType`. BB: `label` (alias `title`), `phase`, `schema` (alias `outputSchema`), and the three together `provider` + `model` + `reasoningLevel`; no isolation and no agent type. Unknown options are rejected by BB.

Composition patterns the two references share (BB's text is the same): pipeline by default; a barrier only for cross-item work (dedupe, early exit, comparing findings); adversarial verification, perspective-diverse verification, judge panel, loop until dry, multi-modal sweep, completeness critic, no silent caps.

## What BB adds around the format

All of this is outside the script and is where Clowdy has to make its own choices.

| Concern | BB | Claude Code |
| --- | --- | --- |
| Run it | Tool `bb_workflow_run` and CLI `bb workflows validate/run/status/history/list/stop`. Source is inline, a workspace file, or a name under `.bb/workflows/<name>.js`. | `Workflow` tool with `script`, `scriptPath` or a saved name. |
| Sandbox | QuickJS (WASM) with a 32 MiB memory limit, a 512 KiB stack, a 1 s synchronous deadline, `eval`, `Function`, `Date` and `Math.random` removed, `Math` and `JSON` frozen. | Not documented beyond "no filesystem or Node API". |
| Meta | Parsed from the AST without running the script (acorn), so validation and the UI know the phases before any agent starts. | Same rule. |
| Structured output | Ajv over a deliberately small JSON Schema subset (no regex, `format`, `$ref`, combinators; 64 KiB, 4096 nodes). The worker gets one tool, `bb_workflow_result`, and two repair attempts. | Forced `StructuredOutput` tool call. |
| Durability | Runs and ordered calls in SQLite. Cache key per call: SHA-256 of the previous call's key, prompt, resolved provider, model, reasoning level and permission mode, output schema and worker-protocol version. On restart or explicit resume the longest unchanged prefix of successful calls is replayed; the first edited, failed, cancelled, incomplete or null call and everything after it runs live. Parallel calls get identities in invocation order. | `resumeFromRunId`: the longest unchanged prefix of `agent()` calls is cached; same script and args hit 100%. |
| Side effects | A successful call that edited files is replayed too; resume is limited to the same workspace, where the effects remain. Nothing says what happens to an effect whose success was not recorded. | Not documented. |
| Failure | A call retries a transient provider failure twice with backoff (persisted, so a restart does not reset it). Auth, config and schema failures do not retry. | Skipped or dead agent returns `null`. |
| Limits | Plugin settings: active runs 4, concurrent agents 8, agent calls 100 (max 1000), run timeout 24 h, retention 7 days, notification size 16 KiB. Snapshotted into each run. | Concurrency `min(16, CPUs - 2)`, 1000 agents per run. |
| Workers | Hidden root threads owned by the run, archived by maintenance, so they do not wake the origin and do not clutter the sidebar. | Subagents of the session. |
| Completion | A message back to the origin thread (at least once, duplicates possible), a live run card, a status card above the composer, a run panel. | The tool result. |
| When to use | "Use a workflow when the user explicitly asks for multi-agent orchestration. Ordinary tasks do not authorize a workflow run." | Opt-in per the tool description; always on only under ultracode. |

## Decision for Clowdy

Adopt the format as it is: one JavaScript file with the literal `meta`, the globals above and Claude's names for the options. A script written for Claude Code or BB then runs in Clowdy with at most a change of model names, and an agent that already knows the format writes it without a new manual. Where the two differ, Clowdy takes the reading that keeps a script portable (see the spec's compatibility table) and adds `engine` and `role`, which map to Clowdy's agents and delegation roles. The spec is `../spec.md`.
