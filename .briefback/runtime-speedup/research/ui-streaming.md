# Streaming and chat switching

Task: CLO-958. Base revision: `c545b5c3fa44cf32839a261ddf715245b921a88a` with the UI stage changes in progress.

## Reproduction

`tools/ui-stream-bench.mjs` drives an isolated Electron fixture window over CDP. It uses the fixture stores rather than a real daemon or private data. It creates two conversations with 24 turns each, 72 fenced TypeScript snippets and 72 tables per conversation; the live answer begins with 50 sections of prose, code and tables. New chunks arrive on a 40 ms timer. Chat switches are requested every 350 ms. Composer typing uses CDP Input.insertText and waits for two animation frames before recording latency.

Run with a real Node binary (the agent PATH's `node` may be Bun) against a fixture page exposing `window.__clowdy.root`:

```sh
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-stream-bench.mjs 9399 /tmp/clowdy-ui-speedup/final 4000 3
```

The same script covers idle, working, streaming, switching and typing. It writes raw traces, CPU profiles and JSON summaries outside the repository. Sources must remain stable during the run: a Vite full reload replaces the fixture root and aborts the benchmark.

## Cause and changes

The initial switching profiles showed about 900 layout flushes across six switches. Many were forced from `useStickToBottom` ref callbacks attached to every code block and table, even when the Scrollable had no stick behavior configured. Removing those refs alone shifted forced layout into the scroll chrome's first measurement without reducing total switching time: the scrollbar still read geometry and wrote thumb dimensions separately for each mounting instance.

The final change batches the initial chrome measurements into one microtask, reads every pending viewport first, then writes the scrollbar styles. Regular redraw, dragging and scroll event handling remain synchronous. Scrollable also leaves stick refs detached when stick-to-bottom is not configured; configured scrollports paused through enabled:false retain their refs and can resume through the public API.

The existing stream implementation already keeps completed turn blocks and stable row contexts. Streamdown 2.7.1 memoizes unchanged streaming blocks. A 66.8 KB preprocessing probe found separateOrderedLists, extractRecap and the markdown lexer each below 0.04 ms median in Bun; they were not the switching hotspot. No markdown parser rewrite was made.

## Interim results

All numbers below are medians of three samples in development React over Vite. The after measurement includes the coordinator's animation changes as well as the scroll fix. It is diagnostic evidence, not the final daily-build result. Idle/working samples lasted 2.5 s before and after; streaming/switching/typing lasted 4 s before and 2.5 s after. Counts must be normalized by operations for those three. Final acceptance should replay equal-duration samples against the preserved baseline and final built daily renderer.

| Scenario | FPS before / after | Style ms/s before / after | Layout ms/s before / after | Paint ms/s before / after | Script ms/s before / after |
| --- | --- | --- | --- | --- | --- |
| Idle | 119.7 / 119.8 | 17.7 / 10.3 | 0.8 / 0.8 | 22.9 / 6.1 | 8.1 / 9.6 |
| Working | 120.2 / 120.0 | 19.4 / 15.4 | 24.5 / 0.7 | 43.7 / 5.5 | 8.9 / 7.9 |
| Streaming | 25.0 / 28.6 | 65.6 / 67.4 | 333.4 / 354.5 | 33.1 / 28.6 | 129.9 / 135.7 |
| Switching | 10.6 / 15.5 | 107.3 / 116.9 | 72.8 / 63.8 | 13.5 / 14.7 | 629.9 / 558.3 |
| Typing during streaming | 20.1 / 22.7 | 83.8 / 86.8 | 322.6 / 309.8 | 37.2 / 27.8 | 145.8 / 137.5 |

Switching median latency: 1268 to 958 ms; typing median latency: 139 to 105 ms. Layout count per switch: median 151.5 before, 16.6 after (9.1x fewer). This does not claim 10x faster chat switching. React development instrumentation (`run` under logComponentEffect/logComponentRender) still dominates much of the switching CPU profile. Native layout of the very long live answer dominates streaming.

Style and layout columns use traced UpdateLayoutTree and Layout durations. Performance.getMetrics reports much of streaming's native layout under RecalcStyleDuration, so that counter alone gives misleading attribution. ScriptDuration and counts remain in each JSON result for direct comparison. FPS is delivered requestAnimationFrame callbacks, not proof that every callback paints.

Evidence directories:

- `/tmp/clowdy-ui-speedup/stream-baseline` — original streaming, switching and typing
- `/tmp/clowdy-ui-speedup/stream-baseline-effects` — original idle and working
- `/tmp/clowdy-ui-speedup/stream-scrollable` — ref-gating-only diagnostic
- `/tmp/clowdy-ui-speedup/stream-scrollable-batched` — five scenarios with final scroll fix and interim coordinator animation changes
- `/tmp/clowdy-ui-speedup/stream-comparison.json` — median summary

## Verification

- Components: Scrollable tests, 4 passed; typecheck passed; lint of the three changed Scrollable files passed
- App: StreamView and Markdown tests, 155 passed
- Viewed `/tmp/clowdy-ui-speedup/stream-scrollable-light.png` and `stream-scrollable-dark.png`: tables, code, composer and chrome remain intact. Theme capture should emulate prefers-color-scheme as well as applying .dark so syntax highlighting follows the theme
- No store changes were needed
- Independent review and final daily-build comparison belong to the coordinator

New coverage extends the existing Scrollable test file for configuring stick behavior after mount, resuming a configured paused scrollport, and initial edge flags. The previous sole test covered only thumb visibility, so it could not cover these semantics.
