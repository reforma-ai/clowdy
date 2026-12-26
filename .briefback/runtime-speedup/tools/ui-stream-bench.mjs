// Replays the same synthetic long conversations through the fixture renderer over CDP.
// Usage: node ui-stream-bench.mjs <CDP port> <output directory> [duration ms] [repeats] [scenario,...]
import fs from 'node:fs/promises';
import path from 'node:path';
import { mountSpinner } from './ui-fixture-effects.mjs';

const port = Number(process.argv[2] ?? 9399);
const output = path.resolve(process.argv[3] ?? '/tmp/clowdy-ui-speedup/stream-baseline');
const duration = Number(process.argv[4] ?? 4000);
const repeats = Number(process.argv[5] ?? 3);
const scenarios = (process.argv[6] ?? 'idle,working,streaming,switching,typing').split(',');
await fs.mkdir(output, { recursive: true });
const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
let nextId = 0;
const pending = new Map();
const listeners = new Map();
ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
        const job = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) job.reject(new Error(JSON.stringify(message.error)));
        else job.resolve(message.result);
    } else listeners.get(message.method)?.(message.params);
};
const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });
const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

await send('Emulation.clearDeviceMetricsOverride');
await send('Emulation.setEmulatedMedia', {
    features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
});
await send('Performance.enable');
await send('Profiler.enable');
await send('Profiler.setSamplingInterval', { interval: 1000 });
if (process.argv[7]) {
    await send('Page.navigate', { url: process.argv[7] });
    await wait(500);
}
for (let attempt = 0; !(await evaluate('Boolean(window.__clowdy?.root?.selectedProject)')); attempt++) {
    if (attempt > 120) throw new Error('Fixture root did not load');
    await wait(500);
}
await evaluate(mountSpinner);
const setup = await evaluate(`(async () => {
    const root = window.__clowdy.root;
    const project = root.selectedProject;
    const ui = root.projectUi(project.id);
    const runIds = ['r-orch-1', 'r-orch-2'];
    const streams = runIds.map(id => root.streams.of(id));
    await Promise.all(streams.map(stream => stream.load()));
    const code = ['export function total(rows: number[]) {', '    return rows.reduce((sum, value) => sum + value, 0);', '}'].join('\\n');
    const section = '### Measurement\\n\\nThe agent checks **streaming** updates, a \`stable value\`, and [the source](https://example.com).\\n\\n' + '\`\`\`typescript\\n' + code + '\\n\`\`\`\\n\\n| Scenario | Result |\\n| --- | --- |\\n| Streaming | Ready |\\n| Switching | Ready |\\n\\n';
    const now = Date.now() - 3600000;
    for (let page = 0; page < streams.length; page++) {
        const stream = streams[page];
        stream.truncate(0);
        for (let turn = 0; turn < 24; turn++) {
            stream.upsert({id: 'bench-' + page + '-' + turn + '-user', runId: runIds[page], seq: turn * 2 + 1, at: now + turn * 2000, body: {kind:'user', text:'Measure conversation ' + page + ', turn ' + turn}});
            stream.upsert({id: 'bench-' + page + '-' + turn + '-answer', runId: runIds[page], seq: turn * 2 + 2, at: now + turn * 2000 + 1000, body: {kind:'assistant', text:section.repeat(3), done:true}});
        }
        project.runs.set(runIds[page], {...project.runs.get(runIds[page]), status:'succeeded', finishedAt:now + 50000});
    }
    const live = {id:'bench-live', runId:runIds[0], seq:49, at:Date.now(), body:{kind:'assistant', text:section.repeat(50), done:false}};
    window.__streamBench = {root, project, ui, streams, live, section, originalRuns:[...project.runs], originalActivityRuns:[...root.activity.runs], originalChats:[...project.chats], originalActivityChats:[...root.activity.chats], timers:[], latencies:[], chunks:0, switches:0, typed:0, frames:0, frame:0};
    ui.openChat('c-1');
    return {historyTurns:24, historyCharsPerChat:section.length*3*24, streamingChars:live.body.text.length};
})()`);
await wait(1500);
if (process.env.CLOWDY_UI_BENCH_CSS)
    await evaluate(
        `document.head.appendChild(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(process.env.CLOWDY_UI_BENCH_CSS)}}))`
    );
const results = [];
for (const scenario of scenarios) {
    for (let repeat = 0; repeat < repeats; repeat++) {
        await evaluate(`(() => {
            const b=window.__streamBench;
            document.querySelector('[data-bench-spinner]').style.display = ${scenario === 'idle' || scenario === 'switching'} ? 'none' : '';
            b.timers.forEach(clearInterval); b.timers=[];
            cancelAnimationFrame(b.frame);
            b.streams[0].truncate(49);
            for (const [id,run] of b.originalRuns) b.project.runs.set(id, ${scenario === 'idle'} ? {...run,status:'succeeded',awaitingUser:undefined,finishedAt:run.finishedAt??Date.now()} : run);
            for (const [id,run] of b.originalActivityRuns) b.root.activity.runs.set(id, ${scenario === 'idle'} ? {...run,status:'succeeded',awaitingUser:undefined,finishedAt:run.finishedAt??Date.now()} : run);
            b.project.runs.set('r-orch-1', {...b.project.runs.get('r-orch-1'),status:${scenario === 'switching' || scenario === 'idle' ? "'succeeded'" : "'running'"}});
            for (const [id,chat] of b.originalChats) b.project.chats.set(id, ${scenario === 'idle'} ? {...chat,workPending:false} : chat);
            for (const [id,chat] of b.originalActivityChats) b.root.activity.chats.set(id, ${scenario === 'idle'} ? {...chat,workPending:false} : chat);
            if (${scenario === 'idle'} && b.root.activity.spaces.some(space=>space.working)) throw new Error('Idle fixture still has pending activity');
            b.ui.openChat('c-1');
            if (${scenario === 'streaming' || scenario === 'typing'}) b.streams[0].upsert(b.live);
            b.latencies=[]; b.chunks=0; b.switches=0; b.typed=0; b.frames=0;
        })()`);
        await wait(500);
        if (scenario === 'typing') {
            await evaluate('document.querySelector(\'[contenteditable="true"][role="textbox"]\')?.focus()');
            await send('Input.dispatchKeyEvent', {
                type: 'keyDown',
                key: 'a',
                code: 'KeyA',
                modifiers: 4,
                windowsVirtualKeyCode: 65,
            });
            await send('Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'a',
                code: 'KeyA',
                modifiers: 4,
                windowsVirtualKeyCode: 65,
            });
            await send('Input.dispatchKeyEvent', {
                type: 'keyDown',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
            });
            await send('Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
            });
            await wait(100);
        }
        const trace = [];
        listeners.set('Tracing.dataCollected', ({ value }) => trace.push(...value));
        await send('Tracing.start', {
            categories: 'devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing',
            options: 'sampling-frequency=1000',
        });
        await send('Profiler.start');
        const before = Object.fromEntries(
            (await send('Performance.getMetrics')).metrics.map(metric => [metric.name, metric.value])
        );
        await evaluate(`(() => {
            const b=window.__streamBench;
            const frame=()=>{b.frames++; b.frame=requestAnimationFrame(frame)}; b.frame=requestAnimationFrame(frame);
            if (${scenario === 'streaming' || scenario === 'typing'}) b.timers.push(setInterval(()=>{
                b.chunks++; b.streams[0].upsert({...b.live, body:{...b.live.body,text:b.live.body.text+' New words arriving'.repeat(b.chunks)}});
            },40));
            if (${scenario === 'switching'}) b.timers.push(setInterval(()=>{
                const started=performance.now(); b.switches++; b.ui.openChat(b.switches%2?'c-2':'c-1');
                requestAnimationFrame(()=>requestAnimationFrame(()=>b.latencies.push(performance.now()-started)));
            },350));
        })()`);
        let stopTyping = false;
        const typing =
            scenario === 'typing'
                ? (async () => {
                      await evaluate(`document.querySelector('[contenteditable="true"][role="textbox"]')?.focus()`);
                      while (!stopTyping) {
                          const started = performance.now();
                          await send('Input.insertText', { text: 'typing ' });
                          await evaluate(
                              `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`
                          );
                          await evaluate(
                              `window.__streamBench.latencies.push(${performance.now() - started});window.__streamBench.typed++`
                          );
                          await wait(80);
                      }
                  })()
                : Promise.resolve();
        await wait(duration);
        stopTyping = true;
        await typing;
        const counts = await evaluate(
            `(() => {const b=window.__streamBench;b.timers.forEach(clearInterval);b.timers=[];cancelAnimationFrame(b.frame);return {chunks:b.chunks,switches:b.switches,typed:b.typed,typedCharacters:document.querySelector('[contenteditable="true"][role="textbox"]')?.textContent.length??0,frames:b.frames,latencies:b.latencies,nodes:document.querySelectorAll('*').length}})()`
        );
        const after = Object.fromEntries(
            (await send('Performance.getMetrics')).metrics.map(metric => [metric.name, metric.value])
        );
        const elapsed = after.Timestamp - before.Timestamp;
        const profile = (await send('Profiler.stop')).profile;
        const complete = new Promise(resolve => listeners.set('Tracing.tracingComplete', resolve));
        await send('Tracing.end');
        await complete;
        const measuredTrace = trace.filter(
            event => event.ts >= before.Timestamp * 1e6 && event.ts <= after.Timestamp * 1e6
        );
        const category = name => measuredTrace.filter(event => event.name === name && event.ph === 'X');
        const time = name => category(name).reduce((sum, event) => sum + (event.dur ?? 0), 0) / 1000 / elapsed;
        const latency = counts.latencies.sort((a, b) => a - b);
        const result = {
            scenario,
            repeat,
            elapsed,
            metricStartSeconds: before.Timestamp,
            metricEndSeconds: after.Timestamp,
            ...counts,
            latencies: undefined,
            rafFPS: counts.frames / elapsed,
            renderedFPS: measuredTrace.filter(event => event.name === 'DrawFrame').length / elapsed,
            styleMsPerSec: ((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000) / elapsed,
            layoutMsPerSec: ((after.LayoutDuration - before.LayoutDuration) * 1000) / elapsed,
            paintMsPerSec: time('Paint'),
            traceStyleMsPerSec: time('UpdateLayoutTree'),
            traceLayoutMsPerSec: time('Layout'),
            scriptMsPerSec: ((after.ScriptDuration - before.ScriptDuration) * 1000) / elapsed,
            taskMsPerSec: ((after.TaskDuration - before.TaskDuration) * 1000) / elapsed,
            styleCount: after.RecalcStyleCount - before.RecalcStyleCount,
            layoutCount: after.LayoutCount - before.LayoutCount,
            paintCount: category('Paint').length,
            latencyMedianMs: latency[Math.floor(latency.length / 2)] ?? null,
            latencyP95Ms: latency[Math.floor(latency.length * 0.95)] ?? null,
        };
        results.push(result);
        const stem = `${scenario}-${repeat}`;
        await fs.writeFile(path.join(output, `${stem}.trace.json`), JSON.stringify({ traceEvents: trace }));
        await fs.writeFile(path.join(output, `${stem}.cpuprofile`), JSON.stringify(profile));
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ setup, results }, null, 2));
        console.log(JSON.stringify(result));
    }
}
ws.close();
