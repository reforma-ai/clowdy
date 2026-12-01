# Review of the workflow script engine (CLO-390)

Reviewer's record. Branch `kachurun/review-workflow-script-engine`, started from `eacfca87`. Code: `apps/daemon/src/workflows/{source,schema,options,key,sandbox}.ts` and their four test files. Bun 1.4.4, macOS arm64, `quickjs-emscripten-core` 0.32.0.

## Defects found and fixed

| # | Defect | Reproduction | Fix |
| --- | --- | --- | --- |
| 1 | The 1 s deadline could be bypassed, and the daemon's thread waited for ever | `for (;;) { (async () => { for (let i = 0; i < 100000; i++) {} })(); }` ran until killed (10 s and more); same with `new Promise(() => {...})` in a loop, `try { await Promise.resolve().then(() => { for (;;) {} }) } catch {}` in an async loop, `.catch(() => spin())`, and an iterator whose `return()` loops while the `for...of` is left by `throw` | QuickJS reports an interrupt as an exception and an async function, a Promise executor, a promise job and the close of an iterator swallow it. The hook `hardenInterrupt` wraps the `shouldInterrupt` callback the WASM module imports (the package catches what its own handler throws): the first poll after the deadline returns true as before, a second one throws `SandboxHardStop` through the engine's frames, the engine is dropped and the run fails with the timeout message. All five vectors end at about the deadline. |
| 2 | A deadline hit that a promise swallowed did not fail the run | `async function loop() { for (;;) await null; } loop(); return 1;` returned 1 after 1 s; `n` returned by a microtask chain differed run to run | `timedOut` fails the run after every entry of the script. The test that expected the old result was inverted. |
| 3 | Stack limit 512 KiB left 11 of 14 recursions through built-ins to the daemon's own stack | see the table below | 192 KiB |
| 4 | `Aborted(Assertion failed: list_empty(&rt->gc_obj_list)...)` on stderr | see below | Silenced with `printErr`; counted in `sandboxStats` as before |
| 5 | `resolveSource` waited for ever on a named pipe | `mkfifo .clowdy/workflows/x.js`; `resolveSource({ name: 'x' })` never settled and held a file-system thread | opened with `O_NONBLOCK`, then the existing "not a file" check refuses it |
| 6 | A poisoned `Array.prototype.join` let a `__proto__` key reach `capabilities.workflow` as `args` | script replaces `join`, calls `workflow('child', { x: 1 })` | `assertJsonValue` on the arguments where they cross |
| 7 | A script could make the run's error as long as its heap | `throw new Error('x'.repeat(10 * 1024 * 1024))` gave a 10 MiB message | cut at 2,000 characters |
| 8 | `phase('A')` in a loop called the host every time | 200,000 host calls in one second | no call when the title is the current one |
| 9 | `executeWorkflow({ sandbox: { stackBytes: 8 MiB } })` broke the engine with "The workflow threw """ | | a limit may only narrow the sandbox's own (`RangeError` otherwise) |
| 10 | `JSON.parse` of a text nested too deeply failed as `SyntaxError: stack overflow (line 1)` in 9 of 60 runs at the new limit | | mapped to the same too-deep message |
| 11 | "is a undefined, which is not JSON" | | "is undefined" |
| 12 | A comment said an engine takes 5 ms | measured 10 ms, on the daemon's thread | comment |
| 13 | The test "a flood of microtasks" raced the memory limit against the time limit | on the original code in 12 runs: 6 out of memory, 3 timeouts, 3 `call_indirect to a signature that does not match` (a WASM trap) | the script that nests promises accepts either reason; a script that keeps what it makes tests the memory |

## The stack limit

Depth reached before the first error, by the stack QuickJS counts (a depth on a row that ended on the daemon's stack is marked N):

| Pattern | 128K | 192K | 256K | 512K |
| --- | --- | --- | --- | --- |
| plain recursion | 741 | 1113 | 1486 | 2975 (the daemon's stack ends at about 2950) |
| async function | 340 | 510 | 681 | N |
| through `map` | 281 | 422 | 564 | N |
| through `toJSON` | 226 | 340 | 454 | N |
| through a getter | 582 | 875 | 1167 | N |
| through `toString` | 291 | 437 | N | N |
| through `sort` comparator | 102 | 153 | 205 | 409 |

At 512 KiB 11 of 14 patterns ended on the daemon's stack, where the script gets no error it can catch and the engine is dropped; at 256 KiB one; at 192 KiB none, with at least 30% to spare (the daemon's stack ends at 230 to 260 KiB of QuickJS's count for the worst pattern). A value 256 levels deep needs about 96 KiB. Not every deep recursion can be moved: `JSON.parse` of a deep text and `flat(Infinity)` overflow the daemon's stack at any limit, because QuickJS does not count per level there; they end the same way as before (engine dropped, readable message). The spec text (3.2, "512 KiB of stack") has to follow.

## The Aborted line

QuickJS asserts that no object is left when its runtime is freed. That fails for an engine that is closed after a chain of more than about 10,000 nested promises (a plain `quickjs-emscripten` script with no sandbox code reproduces it: 10,000 deep closes, 15,000 aborts), after running out of memory half-way through an allocation, and now after the hard stop. The assertion aborts that WASM instance, which throws `RuntimeError`; the sandbox catches it and counts the engine as abandoned. Each run has a module and a memory of its own, so nothing is shared: the next run is unaffected, there is no unhandled rejection, and the memory goes with the garbage collector (40 abandoned engines of a kind, three kinds in a row: RSS peaked at 74 MiB and was 30 to 41 MiB after each collection, from a base of 11 MiB, with no climb). It cannot crash or poison the daemon. Dropping an engine is sound for that reason, and only for it: any new shared state (a pool of modules) would break it.

## Mutation run

79 mutants (limits by one, comparisons, dropped checks, reordered queue, dropped key fields), each against its test file: 63 killed. The survivors were tests that followed their own constants (a limit changed by one passed) and boundaries never tried; they are now killed by tests that assert the spec's numbers and the value at and past each limit. Equivalent or untestable: replacing the blanked meta with nothing instead of spaces (columns are never reported), `options.phase ?? this.phaseTitle` inside a guard, and the extra byte read to catch a file that grows after its size is checked. One mutant (a repeated name in a `type` list) was not run (its pattern did not match).

## Left for a decision or another stage

- Spec 3.2 must say 192 KiB, or the limit goes back.
- The sandbox caps no size that enters the host: a 25 MiB prompt, a 10 MiB `label` or `phase` and a 30 MiB result pass; `log()` and `workflow()` calls are not counted (a script makes about a million host calls of `log` in its second). The numbers are a product choice; the service should bound them (suggested: prompt and result at 1 MiB like the call result of 5.2, label, phase and title at a few hundred characters, `log` cheap per call).
- The schema subset of 3.4 refuses what BB accepts: `$comment`, `deprecated`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `readOnly`, `writeOnly` (and `$schema`, `$id`, which agents often write), although 3.6 says BB's subset is 3.4's.
- Spec 3.2 says `parallel` never rejects; a non-array argument rejects (BB too).
- `agent()` calls that fail validation are neither numbered nor counted against `maxAgentCalls`; the spec says every invocation.
- A call still running when the script returns is aborted, not awaited; the service must record it as cancelled and ignore its late result.
- The depth of 32 counts JSON nesting, so `properties` costs two levels: a schema 16 object levels deep is refused.
- `hardenInterrupt` reads a private field of `quickjs-emscripten-core` 0.32.0 (pinned). A bump that moves it fails every run with a clear message. The structural alternative is to run the engine in a worker thread and terminate it from outside.
- A body can close the wrapper (`}); ...; (async () => {`) and run code at the top level of the wrapper; it gains no power and `workflow_validate` accepts it.

## Not checked

Windows and Linux (the daemon's stack depth, `mkfifo` test is skipped on Windows), a Bun other than 1.4.4, the engine under the real service (it does not exist yet), `scripts/bundle.ts` with the QuickJS WASM, the race between `realpath` and `open` in `resolveSource`, and eight engines alive at once at their 64 MiB.
