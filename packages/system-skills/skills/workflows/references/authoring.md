# Authoring a workflow script

Load this when you write or change a script. The rules and the commands are in [the skill](../SKILL.md); complete scripts are in [patterns](patterns.md); what a run does after you start it is in [runs](runs.md). The format is the one Claude Code's Workflow tool and BB share: a script written for either runs here when it keeps to the options below, and a script written here runs there when it avoids `role`, `engine`, `onRestart` and the `agent()` rejection.

## 1. The file

```js
export const meta = {
    name: 'check-areas',                        // required: lower-case words joined with dashes, 64 characters at most
    description: 'Check each area of a change', // required: one line
    whenToUse: 'After a change touches several areas', // optional
    phases: [{ title: 'Check', detail: 'One call per area' }, { title: 'Summarise' }], // optional, in order, titles unique
    inputSchema: { type: 'object', properties: { areas: { type: 'array', items: { type: 'string' } } }, required: ['areas'] },
    outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
};

phase('Check');
const notes = await pipeline(args.areas, area => agent(`Check ${area} and say what is wrong, in two lines.`, { label: `check ${area}`, phase: 'Check' }));
phase('Summarise');
const summary = await agent(`Summarise these notes in one paragraph:\n${notes.filter(Boolean).join('\n')}`, { label: 'summary' });
return { summary };
```

- `meta` is the first statement and is read without running the script, so the run can show its phases before any agent starts. It is a pure literal: strings in single or double quotes or in backticks without `${}`, numbers, `true`, `false`, `null`, arrays, objects with plain keys, `//` and `/* */` comments, trailing commas. A variable, a call, a spread or a computed key is refused with its line. End the statement with `;`: a line after it that starts with `(`, `[`, a backtick or an operator would continue it.
- `meta` keys: `name`, `description`, `whenToUse`, `phases` (each `{ title, detail? }`; a phase with a `model` is refused, pass `model` to `agent()`), `inputSchema` (the `args` of a run are checked against it, at validate and at run) and `outputSchema` (the returned value is checked; a run whose value does not fit fails). Any other key is refused with its name. Both schemas use the subset of section 4.
- The rest is the body of an async function. No TypeScript, no `import`, no `export` besides `meta`. There must be code after `meta`.
- The source is UTF-8 text of at most 512 KiB, with no control characters except tab, newline and carriage return.
- Names, descriptions and titles are for people: the run shows them. Say what each does.

## 2. The globals

A script sees `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget`, `workflow` and the JavaScript built-ins, nothing else.

### agent(prompt, opts?)

Starts one worker and returns a promise.

- `prompt` is a string of at most 1 MiB. The worker reads it as its first message, after one line that names the workflow and the call number. It sees nothing else of yours: no conversation, no script, no other call. Write it as a brief: the goal, where to look, what not to touch, the form of the answer.
- Without `schema` the promise resolves to the worker's final message, as a string. It is raw data for the script, so ask for the form you need ("Answer with the file paths, one per line").
- With `schema` it resolves to the value the worker submitted with a tool made for it, checked against the schema. A value that does not match is answered with the problems and the worker corrects it in the same turn; the third wrong value fails the call. A worker that ends its turn without a value is told once to submit; ending again fails the call. Prefer a schema whenever the script reads the result: `review.bugs.length` needs an array, not a paragraph.
- A text or a structured result is at most 1 MiB; a larger one fails the call.
- The promise rejects when the call failed for good, with an `Error` whose message says why (the worker's error, `The worker did not finish within N ms`, a refused option or prompt), and with `Workflow cancelled` when the run was stopped. An attempt that fails for a transient reason (the agent overloaded or rate limited, a server error, a broken process or network) is retried as a new worker after 5 s and after 20 s, at most twice; the script sees only the end. Authentication, billing, usage limits, schema and every other failure are final.
- A call beyond `maxAgentCalls` fails the whole run, even when the script catches the rejection.

| Option | Meaning |
| --- | --- |
| `label` (alias `title`) | The worker chat's title and the call's name in the run. At most 200 characters. Not part of the replay key. Give every call one. |
| `phase` | The phase of this call only. At most 200 characters. Not part of the replay key. |
| `schema` (alias `outputSchema`) | The shape of the result, from the subset of section 4. When both names are given they must be equal. |
| `role` | `research`, `code` or `review`: the configured agent, model and effort of that role, as for a thread. Leave it out to inherit yours. |
| `engine` (alias `provider`), `model`, `effort` (alias `reasoningLevel`) | An installed agent, a model and a reasoning level in the agent's own spelling. Checked when the call starts, and at validate when they are string literals. A selection is never replaced by another model: an agent that does not offer it fails the call. Leave them out unless the user asked. |
| `isolation` | `'worktree'`: the worker gets a git worktree and a branch of its own, made as for a thread started with a worktree. The script cannot merge it (section 6). |
| `onRestart` | `'rerun'` (the default) or `'fail'`: what a restart does to this call if it finds it unfinished (section 5). Not part of the replay key. |

An option that is not in the table is refused with its name, so a misspelling is never ignored. `agentType` (Claude Code) is refused: use `role`. The options must be plain JSON: no functions.

### pipeline(items, ...stages)

Takes each item through all the stages on its own, so a slow item never holds up a fast one. A stage is a function `(previous, item, index)`: the first stage gets the item as `previous`, the next gets what the one before returned. It resolves to the array of final values in item order. A stage that throws, or a value that became `null`, ends that item as `null` and skips its remaining stages: a stage may return `null` to drop an item on purpose. The call itself rejects only for a wrong argument (not an array, a hole, a stage that is not a function). `items` has at most 4,096 entries. Use it for everything that has more than one step per item; a barrier between stages is only for work that needs every result (dedupe, a comparison).

### parallel(thunks)

Runs the functions at once and waits for all. It takes functions, never promises: `parallel(items.map(item => () => agent(...)))`. A function that throws resolves to `null`; the order of the results is the order of the functions. At most 4,096 entries. A barrier: use it when the next step needs every result, or to make a call safe to lose.

### phase(title), log(message)

`phase('Check')` sets the phase that the calls started after it belong to, and an option `phase` on one call applies to that call only. A title that is not in `meta.phases` is allowed, but write the ones that are, so the run shows them before they start. `log(text)` records a progress line on the run: at most 500 lines per run and 2,000 characters each, the rest dropped and counted. A value that is not a string is written as JSON. Log what a bound left out ("dropped 3 findings with no file"), not what the script is doing.

### args, budget()

`args` is the JSON the run was started with, deeply frozen, `null` when there was none. It is how a script gets a list, a time, a branch name or anything else that changes between runs: the same `args` and the same script ask the same questions.

`budget()` returns `{ agentCalls, activeAgents, queuedAgents, maxAgentCalls, maxConcurrentAgents }`: the calls invoked so far, the workers running and waiting, and the two limits. The two limits never change during a run: use `maxAgentCalls` to cap a fan-out. The other three depend on timing: put them in `log` and never in a prompt or a condition. Claude Code's `budget.total` and `budget.remaining()` do not exist here.

### workflow(ref, args?)

Runs another workflow inline and resolves to its result. `ref` is a name (the file `.clowdy/workflows/<name>.js`), `{ name }`, `{ scriptPath }` or `{ script }`, as for `clowdy workflow run`. One level only: a child cannot start a grandchild. It shares its parent's call count, concurrency and cancellation; its `meta` is checked, and a failure rejects. At most 100 per run.

## 3. The result

`return` gives the result of the run. It must be JSON: strings, finite numbers, booleans, `null`, plain arrays and plain objects. `undefined` becomes `null` (and an object key with `undefined` is left out); a function, a symbol, a cycle, `NaN` or a class instance fails the run with the path of the value. The message to the origin carries it cut at 16 KiB. Return a summary, counts and paths, not the workers' whole output.

## 4. Schemas

A deliberately small JSON Schema, because the daemon checks the worker's value outside the sandbox and must stay bounded.

- Accepted: `type` (`string`, `number`, `integer`, `boolean`, `null`, `object`, `array`, one or a list), `properties`, `required`, `additionalProperties` (a boolean or a schema; extra keys are allowed unless it is `false`), `items`, `enum` and `const` of scalars, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `minItems`, `maxItems`, `minProperties`, `maxProperties`, `nullable`, and the notes `title`, `description`, `default`, `examples`, `$comment`, `$schema`, `$id`, `deprecated`, `readOnly`, `writeOnly` (ignored).
- Refused, with the path of the keyword: `pattern`, `patternProperties`, `format`, `$ref`, `$defs`, `definitions`, `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `uniqueItems`, `contains`, `propertyNames`, the dependent and unevaluated keywords, an `enum` of objects or arrays, and any keyword it does not know. To say "one of two shapes", use an `enum` of strings plus optional properties.
- Limits: 64 KiB, 4,096 nodes and 32 levels (`properties` costs two), no cycles.
- Put `description` on each property: the worker reads the schema and the description is how it knows what a field means. Make fields that may be absent optional rather than nullable, and use `enum` for a verdict (`{ type: 'string', enum: ['pass', 'fail'] }`) so the script can branch on it.

## 5. Determinism, and a script that survives a restart

The script is evaluated again from its first line after every restart, so it must ask the same questions in the same way.

- Removed: `Date` (pass a time in `args`), `Math.random`, `eval`, the `Function` constructors, `import()`, `WeakRef`, `FinalizationRegistry`. There is no `require`, `process`, `fetch`, timer or `console` (use `log`). `Math` and `JSON` are frozen. Using one fails the run with a message that says what to do instead.
- Vary prompts by index or by item, never by chance or time. Do not build a prompt from the order in which results arrive: a list that you `push` into from inside `parallel` or `pipeline` has the order of completion, which differs between runs. Take the results as the array `parallel` and `pipeline` return, in order, and build the next prompt from that.
- A script that computes for more than 1 second without an `await`, uses more than 32 MiB of heap or nests deeper than 192 KiB of stack is stopped and the run fails. Keep loops over `args` small; the hard work belongs to the agents.
- **Replay.** A call is identified by what it asks: its prompt, its resolved selection (`engine`, `model`, `effort`), its permission mode, `isolation` and `schema`. After a restart a call that finished is not started again: its recorded answer returns at once, wherever it is in the script and whenever it is invoked. `label`, `phase` and `onRestart` are not part of it, so renaming a label never reruns anything, and changing one word of a prompt reruns that call. Two calls with the same prompt are the same question: ask the same thing twice only when you want two answers, and vary the prompt (an angle, a number) when you want two different ones. A call whose worker answered is a call that succeeded, even when the answer reports a failure (`ok: false`): a resume replays it. To run such a call again after you fixed the project, change what it asks, with an attempt number from `args` that the prompt mentions only when it is above 1 ([patterns](patterns.md), pattern 4).
- **At least once.** A call that was running when the daemon stopped has an unknown outcome. By default it runs again as a new worker, from the state the first attempt left, and its prompt starts with a note that an earlier attempt was interrupted and may have changed files. So write a writer's instruction so that doing it twice is harmless:

  | Not this | This |
  | --- | --- |
  | `Add the section to README.md` | `Make sure README.md has a "Setup" section; add it only if it is missing` |
  | `Open a pull request for this branch` | `Open a pull request for this branch unless one exists (check with gh pr list --head <branch>)` |
  | `Commit your work` | `Commit your work unless it is committed already` |
  | `Rename foo to bar everywhere` | `Rename foo to bar in <file>; the file may already be done` |

- **Must not happen twice.** For a call whose effect cannot be repeated (a message sent, a release, a payment), set `onRestart: 'fail'`: a restart that finds it unfinished fails it with `interrupted by a restart, outcome unknown` instead of running it again, and the script decides, usually by asking a read-only call what the state is. Nothing ties an outside write to the record that the call succeeded, so even `onRestart: 'fail'` cannot promise exactly once.
- An `isolation: 'worktree'` call that is rerun gets a new worktree: what the first attempt did lives in the old one and is not there. Its note says so; write the call so that it starts the work from the repository's state.
- A finished call's effects (files written, commits) are not undone or checked by replay. They exist in the folder the run started in; a resume is refused when the origin works elsewhere now.

## 6. Writers in parallel

Workers share your folder. Two writers on the same file overwrite each other. Either give each writer files nobody else touches (state them in the prompt: "Edit only `src/a/`"), or give each `isolation: 'worktree'`: a worktree and a branch per worker, started from the branch you work on as it stands when the worker's first turn begins, so commit what the workers need first. A fresh worktree holds the repository's files only: dependencies are not installed, so tell the worker to install what it needs. The script cannot merge: ask each worker to return its branch name (`git branch --show-current`) and what it changed, then merge the branches yourself, with git, after the run ends ([patterns](patterns.md) has the script and the plan for the merge). Decide how the branches come back before you start.

## 7. Errors, and what the script sees

| What happens | What the script sees | What the run does |
| --- | --- | --- |
| A call fails for good | `agent()` rejects with the worker's error | Goes on if the script catches it or the call is in `parallel` or `pipeline` (they give `null`); fails with that error if not |
| A stage of `pipeline` throws | The item is `null` in the result | Goes on |
| The script throws, or returns something that is not JSON | Nothing: the run ends | Fails with the message and the line |
| The script passes `maxAgentCalls`, `runTimeoutMs`, the 1-second computation or the memory limit | Nothing: the run ends | Fails with the reason, and the workers stop |
| You or the user stop the run | `agent()` rejects with `Workflow cancelled` | Ends `cancelled`; the script gets no more answers, so do not rely on a `catch` to clean up |
| The daemon restarts | Nothing: the script starts again from the first line | Replays the finished calls (section 5) |

`null` from `parallel` or `pipeline` means "this item failed". Count them and say so, or fail on purpose when too many are lost. Never let a lost item look like a clean result:

```js
const lost = results.filter(result => result === null).length;
if (lost > 0) log(`${lost} of ${results.length} items failed and are left out`);
if (lost > results.length / 2) throw new Error('More than half of the items failed');
```

A single call you can lose and want to know about:

```js
const answer = await agent('Check the build', { label: 'build' }).catch(error => `failed: ${error.message}`);
```

## 8. Bounds, in one place

| What | Limit |
| --- | --- |
| Source | 512 KiB UTF-8 |
| `pipeline` and `parallel` entries | 4,096 |
| Agent calls per run | 100 by default (`maxAgentCalls`, up to 1,000), replays included |
| Workers at once | 8 by default (`maxConcurrentAgents`, up to 64); the rest wait in order |
| `workflow()` calls per run | 100, one level deep |
| Prompt, text result, structured result | 1 MiB each |
| Label and phase | 200 characters |
| Log | 500 lines, 2,000 characters each |
| Schema | 64 KiB, 4,096 nodes, 32 levels |
| Script computation | 1 second without an `await`, 32 MiB of heap, 192 KiB of stack |
| A call, a run | 1 hour, 24 hours by default |

Workers are also ordinary runs of the daemon and wait for a free slot like any other: a fan-out of 50 with 8 allowed workers takes about 7 rounds of the slowest worker.
