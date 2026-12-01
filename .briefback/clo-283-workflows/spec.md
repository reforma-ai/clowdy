# Clowdy workflows: specification

Task: `CLO-283`. Status: settled for the mechanics, 2026-11-30. The user chose the scope: mechanics now, the interface that shows a running workflow later, as its own task. Research: [research/format.md](research/format.md) (the two source formats), [research/when.md](research/when.md) (when a workflow pays off), [research/index.md](research/index.md) (the earlier survey of options).

## 1. What this is

A workflow is a JavaScript file that holds the control flow of a piece of multi-agent work: what fans out, what runs after what, what verifies, what is returned. The agents do the thinking; the script only coordinates. Clowdy runs the script in a sandbox, starts one worker chat per `agent()` call, records every call, and can continue after a restart without repeating finished calls.

Settled decisions:

1. **The format is Claude Code's and BB's.** They are one format (see the research). A script written for either runs in Clowdy; a script written for Clowdy runs in them, as long as it keeps to the common options.
2. **The script is deterministic and powerless.** It sees `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget`, `workflow` and the JavaScript built-ins. No filesystem, shell, network, import, clock or randomness. Its only effects are the agents it starts.
3. **The authority is the agents'.** A worker has the tools and permissions of an ordinary Clowdy thread of the chat that started the run. The sandbox is not a permission boundary for them.
4. **Durability is replay of recorded calls.** The script is evaluated again from its first line; a call whose request is identical to a recorded successful one returns the recorded answer instead of starting a worker.
5. **No interface in this task.** The daemon exposes the data and the control (tools, shell command, read routes, events); how a run is drawn is a separate task.

Not in scope: starting a workflow on a schedule or a trigger (`CLO-282` automations, `CLO-285`), running on a remote machine (`CLO-280`), a visual editor, exactly-once effects, undoing effects, cost budgets in tokens, retention sweeps (a run lives as long as the chat that started it).

## 2. Words

| Word | Meaning |
| --- | --- |
| Workflow | The script file. |
| Run | One execution of a workflow, with its own id `wfr_…`, arguments and recorded calls. |
| Call | One `agent()` invocation, numbered from 0 in the order the script first invoked it; identified by what it asks (6.2), not by its number. |
| Worker | The chat that carries out one attempt of a call. A call that is retried has several workers. |
| Origin | The chat whose agent started the run. It receives the completion and is the authority the workers inherit. |

## 3. The script

### 3.1 Shape

```js
export const meta = {
    name: 'review-change',                       // required, lower-case kebab-case, 1 to 64 characters
    description: 'Review a change and verify the findings', // required, one line
    whenToUse: 'After a change touches several packages',    // optional
    phases: [{ title: 'Review', detail: 'One review per area' }, { title: 'Verify' }], // optional, ordered
    inputSchema: { type: 'object', properties: { areas: { type: 'array', items: { type: 'string' } } }, required: ['areas'] }, // optional, BB
    outputSchema: { type: 'array' },             // optional, BB: the returned value is checked against it
};

phase('Review');
const reviews = await pipeline(args.areas, area => agent(`Review ${area}`, { label: `review:${area}`, phase: 'Review' }));
return reviews.filter(Boolean);
```

- `meta` is the first statement. It is a pure literal: strings, numbers, booleans, `null`, arrays, objects with plain keys, `//` and `/* */` comments, trailing commas, and template strings without `${}`. Variables, calls, spreads and computed keys are refused with their line. It is read without running the script, so a run can show its phases before any agent starts.
- The rest is the body of an `async` function: `await` works at the top, `return` gives the result of the run. The result must be JSON (`undefined` becomes `null`). No TypeScript syntax, no `import`, no `export` other than `meta`.
- Source is UTF-8 text of at most 512 KiB, without control characters other than tab, newline and carriage return.

### 3.2 Globals

| Global | Contract |
| --- | --- |
| `agent(prompt, opts?)` | Starts one worker and returns a promise. Without `schema` it resolves to the worker's final message as a string. With `schema` it resolves to the value the worker submitted, validated. It rejects when the call failed for good (after retries) or the run was cancelled. |
| `pipeline(items, ...stages)` | Takes each item through all stages on its own, no barrier between stages. A stage receives `(previous, item, index)`. A stage that throws, or an item that became `null`, drops that item to `null` and skips its remaining stages. Resolves to the array of final values in item order. |
| `parallel(thunks)` | Runs the thunks at once and waits for all. A thunk that throws resolves to `null`. The result keeps the order of the thunks. The call rejects only when its argument is not an array, as in BB. |
| `phase(title)` | Sets the current phase. Calls started after it belong to it. A call's own `opts.phase` applies to that call only. A title not in `meta.phases` is allowed. |
| `log(message)` | Records a progress line on the run (at most 500 per run, 2,000 characters each; the rest are dropped and counted). |
| `args` | The JSON the run was started with; `null` when none. Frozen. |
| `budget()` | The run's limits and use: `{ agentCalls, activeAgents, queuedAgents, maxAgentCalls, maxConcurrentAgents }`. Claude's object form (`budget.total`, `budget.remaining()`) is not provided: Clowdy has no token target to report; `budget.total` and `budget.remaining` do not exist, and a script that needs them must not rely on them. |
| `workflow(ref, args?)` | Runs another workflow inline and resolves to its result. `ref` is a name, `{ name }`, `{ scriptPath }` or `{ script }`. One level only: a child cannot start a grandchild. The child shares the parent's calls counter, concurrency, cancellation and numbering of calls. Its `meta` is checked; a failure rejects. |

`pipeline` and `parallel` accept at most 4,096 entries. `Date`, `Math.random`, `eval`, `Function`, `import()` and the generator and async constructors are unavailable; `Math` and `JSON` are frozen. A script that runs more than 1 second without yielding to an `await`, uses more than 32 MiB of script heap (each run's engine has a 64 MiB wall besides), or nests deeper than 192 KiB of stack is stopped and the run fails with that reason.

### 3.3 `agent` options

| Option | Type | Meaning |
| --- | --- | --- |
| `label` (alias `title`) | string | Display name of the call. Not part of the replay key. When both are given they must be equal. |
| `phase` | string | Phase of this call. Not part of the replay key. |
| `schema` (alias `outputSchema`) | JSON Schema | The shape of the result, from the subset in 3.4. When both are given they must be structurally equal. |
| `role` | `research` \| `code` \| `review` | The configured delegation role (agent, model and effort), as `thread_spawn` has. Clowdy only. |
| `engine` (alias `provider`) | string | An installed agent id. Clowdy; `provider` is BB's name. |
| `model` | string | The model in the agent's own spelling. |
| `effort` (alias `reasoningLevel`) | string | The reasoning level in the agent's own spelling. |
| `isolation` | `'worktree'` | The worker gets a git worktree and branch of its own (as `thread_spawn` with `worktree`). Claude's option; the daemon makes the worktree. The script cannot merge it: bringing the work back is the origin's job. |
| `onRestart` | `'rerun'` \| `'fail'` | What happens to this call when a restart finds it unfinished. Default `rerun` (see 6.3). Clowdy only. |

Unknown options are refused with the option's name, so a misspelling is not silently ignored; `agentType` (Claude) is refused with the hint to use `role`. An explicit selection (`engine`, `model`, `effort`) is checked against the installed agents when the call starts and again by `validate`; it never falls back to another model. With no selection the worker uses the origin's agent, model and effort, as a thread does.

### 3.4 Schemas

Structured results use a deliberately small JSON Schema subset, because the validator runs outside the sandbox and must stay bounded: `type` (one name or a list), `properties`, `required`, `additionalProperties` (boolean or schema), `items`, `enum` and `const` with scalar values, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `minProperties`, `maxProperties`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `nullable`, and the annotations `title`, `description`, `default`, `examples`, `$comment`, `$schema`, `$id`, `deprecated`, `readOnly`, `writeOnly` (ignored). Refused, with the path of the keyword: `pattern`, `format`, `$ref`, `$defs`, `allOf`/`anyOf`/`oneOf`/`not`, `if`/`then`/`else`, `uniqueItems`, `contains`, dependent and unevaluated keywords, `enum` of objects or arrays, and any unknown keyword. A schema is at most 64 KiB, 4,096 nodes and 32 deep (JSON nesting: `properties` costs two levels), without cycles or the keys `__proto__`, `constructor`, `prototype`.

### 3.5 Where a script comes from

`workflow_run` and `workflow_validate` take exactly one of:

- `script`: the source itself.
- `scriptPath`: a path relative to the folder the origin chat works in (its worktree when it has one), or an absolute path inside it. Anything that leaves the folder, a missing file, a file over 512 KiB or one that is not UTF-8 is refused.
- `name`: `<folder>/.clowdy/workflows/<name>.js` of the same folder. `name` is lower-case kebab-case. There is no search of other places and no bundled workflows.

The source text is read once, when the run starts, and stored with the run: editing the file later does not change a run in progress (a resume takes the file again, see 7.4).

### 3.6 Compatibility

| | Claude Code | BB | Clowdy |
| --- | --- | --- | --- |
| `meta` literal, body, globals | yes | yes | yes |
| `label`, `phase`, `schema` | yes | yes (`title`, `outputSchema` aliases) | yes, with the aliases |
| Selection | `model`, `effort` | `provider` + `model` + `reasoningLevel` together | `engine`/`provider`, `model`, `effort`/`reasoningLevel` each alone; `role` |
| `isolation: 'worktree'` | yes | no | yes |
| `agentType` | yes | no | refused |
| `budget` | token target object | `budget()` limits | `budget()` limits |
| `agent` after a failure | `null` when skipped or dead | rejects | rejects (a script that wants `null` uses `parallel`/`pipeline` or `try`) |
| Schema | full JSON Schema | a subset | the subset of 3.4, which accepts what BB's subset accepts and a few annotations more |
| Nested `workflow()` | one level | one level | one level |
| Resume | `resumeFromRunId`, prefix | `resumeRunId`, prefix | `resume`, prefix (7.4); restart of the same run replays by recorded history (7.3) |

A script that uses only the common column behaves the same in all three, except that `agent()` rejection differs; guard a call you cannot lose with `parallel`.

## 4. Runs

### 4.1 States

`queued` (waiting for a free run slot or for the daemon to pick it up), `running`, `succeeded`, `failed`, `cancelled`, `interrupted`. The last three besides `succeeded` are final; a final run is never changed, a resume makes a new run. `interrupted` is a run that a restart cut off and that was not continued (7.3).

### 4.2 Limits

Defaults live in the daemon configuration and are copied into each run when it is created, so a change affects later runs only.

| Limit | Default | Range | Meaning |
| --- | --- | --- | --- |
| `maxActiveRuns` | 4 | 1 to 32 | Runs executing at once across the daemon (live read, not copied). Further runs wait `queued`. |
| `maxConcurrentAgents` | 8 | 1 to 64 | Workers of one run at once, a child workflow's included. The rest wait in order. |
| `maxAgentCalls` | 100 | 1 to 1,000 | `agent()` invocations of one run, replayed ones included. One more fails the run. |
| `runTimeoutMs` | 24 h | 1 min to 7 days | Wall time from first start. The run fails and its workers are stopped. |
| `callTimeoutMs` | 1 h | 1 min to 24 h | Wall time of one worker attempt. |
| `maxRecoveries` | 3 | 0 to 10 | How many restarts continue the same run automatically. |

A worker is an ordinary run of its chat and also counts against the daemon's own caps (global, per agent, per project, `scheduler.ts`): a workflow with 64 allowed workers does not exceed them, its workers wait for a slot like any other run. The coordinator itself (the script) holds no slot, so a workflow never starves its own workers.

### 4.3 What the origin receives

The start returns at once with `runId` and the state. When the run reaches a final state the daemon sends the origin chat a message, once, that starts a turn of the origin when it is at rest: the run id, name, state, duration, calls (live, replayed, failed), for a success the returned value cut at 16 KiB, for a failure the error. The origin is not woken by workers. A message that could not be delivered (the origin is archived or deleted) is recorded as abandoned. `workflow_status` is the authority when the message was cut or lost. The message carries `wfr_…`, so a duplicate after a restart is recognisable.

## 5. Workers

### 5.1 What a worker is

A call starts a new chat in the origin's project, working where the origin works (its folder, its worktree when it has one, or the worktree it makes for `isolation: 'worktree'`), in autopilot like every thread: it has no tool to ask the user and what it cannot decide it says in its answer. It is an ordinary thread of the origin chat (a child chat, `parentChatId` = the origin), so the user finds it where they find every thread: nested under the chat that started the workflow, open to read, to message and to stop, folded away when its run is over. Nothing about it is hidden in this version; an interface of its own for runs comes later (a separate task) and may group or hide workers then. It carries the marker `workflowRunId` and `workflowCall` (write-once), and the marker changes three things only: the worker does not send the origin a thread notice when it stops (the origin is told once, when the run ends: 4.3), it does not count against the origin's thread limits (`maxThreads`, `maxActiveThreads`; the run's own `maxConcurrentAgents` bounds it instead), and `thread_list` leaves workers out unless asked, so a fan-out of fifty does not flood the origin agent's context. Thread depth counts as for any thread: a chat at the depth limit cannot start a workflow, as it cannot start a thread. Its title is the call's `label`, else `<workflow name> #<index>`.

The first message of a worker is the call's prompt with a short frame: it is a worker of a workflow, its final message is the value the script receives (raw data, not a message to a person), and for a structured call it must submit the value with the `workflow_result` tool.

### 5.2 Result

- Text call: the final message of the worker's turn, after the last user message, as `lastTurnText` reads it for threads. The call succeeds when the worker's run ends `succeeded` and the text is not empty. A worker that still has background work open is not finished.
- Structured call: the worker's only means to answer is `workflow_result({ value })`. The daemon validates the value against the schema. An invalid value is answered with the validation error and the worker, still in its turn, tries again; the third invalid value fails the call. A worker that ends its turn without submitting is told once to submit; ending again without a value fails the call.
- A text result is limited to 1 MiB, a structured one to 1 MiB of JSON; larger fails the call.

### 5.3 Failure and retry

A worker attempt fails when its run ends `failed`, is cancelled, is interrupted by a restart or exceeds `callTimeoutMs`. A failed attempt whose failure is transient (the agent was overloaded, rate limited, answered with a server error, or the network failed; classified from the run's failure code) is retried as a new worker after 5 s, then 20 s, at most twice; the count is stored with the call, so a restart does not reset it. Authentication, configuration, schema and every other failure is final. After the last failure the call fails, `agent()` rejects with the worker's error, and the script decides what to do: `parallel` and `pipeline` turn it into `null`.

## 6. Durability

### 6.1 What is stored

- The run: id, origin chat, project, name, description, phases, source text and its hash, arguments, state, current phase, result or error, the limits it started with, the run it resumed (if any), restart count, times, completion delivery.
- Each call: run, index, replay key, label, phase, prompt, options, state, attempts, worker chats, result or error, whether it was replayed and from which run and index, times.
- Log lines of the script (capped as in 3.2).

All of it is written in transactions of the same database as chats, in the same transaction that changes the state. Prompts and results are stored in full; nothing is encrypted or redacted by the daemon, so a script must not put secrets into prompts. A run's rows disappear with its origin chat.

### 6.2 Replay key

The key of a call is the SHA-256 of a canonical JSON (sorted keys, no whitespace) of: a version tag, the prompt, the resolved selection (engine, model, effort), the permission mode the worker runs in, the isolation, the schema (or `null`) and the protocol version of the worker frame. `label`, `title`, `phase` and `onRestart` are not in it.

The identity of a call within a run is its key and its occurrence: the *k*-th call of the run with that key (identical requests are interchangeable, so which of them gets which record does not matter). The identity does **not** depend on when the call was invoked relative to others. A call that waits for the answer of another (a later stage of a `pipeline`) is invoked in the order those answers arrive, which is not the same in a replay as in the first execution, so numbering by invocation order would not match; content does. The call's `index` is its place in the order of first invocation, kept for display and for paging; a call found again by identity keeps its stored `index`, a new one gets the next free number.

### 6.3 Restart of a run (same run, same source)

When the daemon starts, workers that were running are marked interrupted as every run is. Each workflow run that was `queued` or `running` is then continued, up to `maxRecoveries` times, in this way:

1. Calls that were `running` become `interrupted`; their workers are left as they are, as history.
2. The run's own source is evaluated from the first line.
3. For each invoked call, if a call with the same identity (key and occurrence, 6.2) exists in `succeeded`, its recorded result is returned at once, and the call is counted as replayed. This holds also for calls that were invoked after an unfinished one: the history is a record of what happened, and the script is deterministic, so it asks the same questions, in whatever order the answers arrive.
4. A call that is unrecorded, unfinished, failed or cancelled starts live. An interrupted call starts a new worker whose prompt is preceded by a note: an earlier attempt was interrupted by a restart and may have changed files already; look at the current state before doing anything again, and do not repeat what is done. With `onRestart: 'fail'` it fails instead, with the error `interrupted by a restart, outcome unknown`, and the script handles it.
5. A call with no record of its identity is live, which is the normal case for work not yet started. A script that asks questions the history never held (it should not, since the script and `args` are stored and it is deterministic) simply runs those calls live; the run records a note when a recorded call is left unused at the end.

A run with more restarts than `maxRecoveries` becomes `interrupted`.

### 6.4 Resume of a finished run (new run)

`workflow_run` with `resume: <runId>` starts a new run from a final run of the same project (and a script that may be edited): the calls are replayed while nothing has run live yet: a call is replayed when its identity (6.2) has a succeeded record in the old run **and** every call the new run invoked before it was replayed too. The first call that is changed, new, failed, cancelled, interrupted or without a result runs live, and so does every call invoked after it, whatever its key: an edit may have changed the files that later calls would see. A replayed call is copied into the new run with a pointer to its source. The resume takes `args` of the old run unless new `args` are given. It is refused when the origin's folder differs from the old run's, because a replayed call stands for files that may exist only there.

### 6.5 Effects: what is and is not promised

- A `succeeded` call is recorded once and is never started again by a restart. It is replayed by resume only in the same folder (6.4). Its effects (files written, commits, messages sent) are not undone, copied or checked.
- A call that was running when the daemon stopped has an unknown outcome. By default it runs again, from the state the first attempt left, with the note of 6.3: **at least once**. A script that does something that must not happen twice sets `onRestart: 'fail'`, or makes the instruction idempotent ("create the pull request unless one exists for this branch").
- Nothing ties an external write to the record that the call succeeded. A crash between the write and the record repeats the call. The daemon offers no idempotency keys to the outside world.
- Cancelling does not undo anything.
- Parallel workers in one folder can overwrite each other's files; use `isolation: 'worktree'` for writers, or disjoint instructions.

## 7. Cancellation

`workflow_stop` (the origin's agent, or the user later) records the cancellation first, in one transaction: the run becomes `cancelled`, queued calls become `cancelled`. Then the daemon stops the worker chat of every running call as a Stop does, rejects the pending `agent()` promises with `Workflow cancelled`, interrupts the sandbox and disposes it. A call that finishes after the record keeps its late result in its row but does not reach the script. Stopping a final run changes nothing and says so. Stopping the origin chat's own turn does not stop its workflows; archiving or deleting the origin chat does (the runs are cancelled, then removed with the chat). A cancelled run can be resumed (6.4).

## 8. Authority

- A worker runs with the origin run's engine, model and effort unless the call selects others, in autopilot, with the permission preset of its project and engine as a thread has it. A script cannot raise a worker's permissions, choose a preset or name tools.
- The origin must be allowed to start threads for `workflow_run` to be allowed: a chat at the depth limit cannot start a workflow, as it cannot start a thread.
- The sandbox gives the script nothing but the globals of 3.2: it cannot read the project, the environment or the network, and cannot call a worker's tools. What it can do is spend the origin's agent capacity; `maxAgentCalls`, `maxConcurrentAgents` and `runTimeoutMs` bound that.
- A worker that edits files, commits or runs commands does so with the user's authority, like any thread. A script from an untrusted source is therefore as dangerous as a prompt from one: `scriptPath` and `name` are confined to the folder, but an agent that writes a script is the same agent that could do the work directly.

## 9. Surfaces

All surfaces are views of the same service in the daemon.

**Tools of the origin (and the `clowdy workflow …` shell command with the same flags):**

| Tool | Does |
| --- | --- |
| `workflow_validate` | Parses and checks a source (shape, `meta`, schemas, literal agent selections, size), without starting anything. Answers `{ ok, name, description, phases, errors: [{ line, message }] }`. |
| `workflow_run` | Validates and starts a run (`script` or `scriptPath` or `name`, `args`, `resume`). Answers `{ runId, state }` at once. |
| `workflow_status` | One run: state, phase, calls by state (live, replayed, failed, queued: a call between two attempts; a call that waits for a free worker place is not recorded until it starts, and the script sees it in `budget().queuedAgents`), restarts, completion delivery, the result cut at 4,000 characters (with its size), the error. Bounded. |
| `workflow_history` | The calls of a run, a page at a time (`cursor`, `limit` up to 100): number, label, phase, state, replayed, attempts, worker chat ids, error, a 300-character preview of the result. With `call` one call in full, its prompt and result cut at 20,000 characters. |
| `workflow_list` | The runs of this chat, newest first; `all` for the project. Compact. |
| `workflow_stop` | Cancels a run. |

**Tool of a worker:** `workflow_result({ value })`, present only on the chats of structured calls.

**Daemon API (read only, for the interface to come):** the list of runs of a project, one run with its calls and log, the workers of a run; and events on the existing stream when a run or a call changes state. The write side is the tools above. The exact routes are in the protocol package.

## 10. Checks

Each line is a check the build must pass, with the fake engine unless it says "real".

1. Sequential and parallel: `agent` returns text; `pipeline` runs stages per item without a barrier; `parallel` keeps order and turns a throw into `null`.
2. Bounded concurrency: with `maxConcurrentAgents: 2` and 6 calls, never more than 2 workers run; global caps are respected; no deadlock when the daemon's own cap is 1.
3. Structured output: a valid value returns as an object; an invalid one is repaired within the same worker; the third invalid value fails the call; a worker that never submits fails it.
4. Failure: a failing call rejects `agent()`; in `parallel` it is `null` and siblings finish; a transient failure retries twice and then fails; the retry count survives a restart.
5. Cancellation: stop while calls are queued, running and nested (`workflow()`), and while a completion races: the run ends `cancelled`, no worker is left running, no later call starts.
6. Restart: kill the daemon with calls succeeded, running and not yet started; after start the run continues, the succeeded calls are not run again (counted as replayed, their workers not re-created), the running one runs again with the note, the rest run live, the result equals an uninterrupted run's; with `onRestart: 'fail'` the interrupted call fails; after `maxRecoveries` the run is `interrupted`.
7. Resume: after a failure, fix the script after call *k* and resume; calls before *k* are replayed, *k* and later are live; an edit of an early prompt replays nothing after it; a changed folder refuses the resume.
8. Sandbox: `Date`, `Math.random`, `eval`, `Function`, `import()`, `require`, `process`, `fetch` are unavailable; a `while(true){}` is stopped after 1 s and fails the run; a memory bomb fails the run; the script cannot reach the daemon's objects.
9. Source: `meta` errors name the line; `scriptPath` outside the folder, a file over 512 KiB and a name with a slash are refused.
10. Origin: the completion message arrives once, wakes the origin at rest, is queued when it is busy, and is abandoned when it is gone; a worker stopping does not wake the origin.
11. Real: one real run with a real agent (a two-call pipeline) from a chat, then the same with the daemon restarted in the middle.
