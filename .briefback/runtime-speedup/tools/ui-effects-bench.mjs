// Run with Node against an isolated fixture Electron window, remote debugging port 9398.
// node .briefback/runtime-speedup/tools/ui-effects-bench.mjs <output-dir> [repeats=3] [seconds=3]
import fs from 'node:fs/promises';
import { mountSpinner } from './ui-fixture-effects.mjs';
const [
    out = '/tmp/clowdy-ui-speedup/before',
    repeats = '3',
    seconds = '3',
    url = 'http://127.0.0.1:5398/?fixtures=static&chat=c-1',
    port = '9398',
] = process.argv.slice(2);
await fs.mkdir(out, { recursive: true });
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const ws = new WebSocket(targets.find(p => p.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0;
const requests = new Map();
let trace = [];
let completed;
ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
        const p = requests.get(m.id);
        requests.delete(m.id);
        m.error ? p.reject(m.error) : p.resolve(m.result);
    } else if (m.method === 'Tracing.dataCollected') trace.push(...m.params.value);
    else if (m.method === 'Tracing.tracingComplete') completed?.();
};
const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
        requests.set(++id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });
const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
await send('Emulation.clearDeviceMetricsOverride');
await send('Emulation.setEmulatedMedia', {
    features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
});
await send('Page.enable');
await send('Performance.enable');
await send('Profiler.enable');
await send('Profiler.setSamplingInterval', { interval: 1000 });
const rules = {
    none: '',
    spinner:
        '[class*="Spinner__arc"], [class*="Spinner__rotation"], [class*="Spinner__spinner"] {animation:none!important}',
    shimmer: '[class*="Shimmer__root"] {animation:none!important}',
    dot: '[class*="StatusDot__dot"], [class*="StatusDot__dot"]::after {animation:none!important}',
    progress: '[id^="progress-loader-"] {animation:none!important}',
    clocks: '',
    mascot: '[class*="CornerMascot__host"] * {animation:none!important;transition:none!important}',
    ring: '',
    all: '*,*::before,*::after{animation:none!important;transition:none!important}',
};
const results = [];
for (let repeat = 0; repeat < Number(repeats); repeat++)
    for (const [name, css] of Object.entries(rules).filter(
        ([name]) => !process.env.CLOWDY_EFFECTS || process.env.CLOWDY_EFFECTS.split(',').includes(name)
    )) {
        const token = `${repeat}:${name}:${Date.now()}`;
        const init = await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `
 window.__ablationRingWrites=0;window.__ablationClockTicks=0;
 const setAttribute=Element.prototype.setAttribute;
 Element.prototype.setAttribute=function(name,value){if(name==='data-ring-angle'&&${name === 'ring' || name === 'all'}){window.__ablationRingWrites++;return;}return setAttribute.call(this,name,value)};
 const interval=window.setInterval;
 window.setInterval=function(fn,ms,...args){return interval.call(this, (...values)=>{if(ms===1000&&${name === 'clocks' || name === 'all'})window.__ablationClockTicks++;else fn(...values)},ms,...args)};
 const install=()=>{if(!document.head)return;document.head.appendChild(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(css)}}));observer.disconnect()};
 const observer=new MutationObserver(install);observer.observe(document,{childList:true,subtree:true});install();window.__clowdyAblationReady=${JSON.stringify(token)};
 `,
        });
        await send('Page.navigate', { url });
        for (let attempt = 0; attempt < 300; attempt++) {
            if (
                await evaluate(
                    `!!window.__clowdy?.root && !!document.querySelector('[data-chat-composer]') && window.__clowdyAblationReady === ${JSON.stringify(token)}`
                )
            )
                break;
            if (attempt === 299) throw new Error('Fixture did not load');
            await sleep(100);
        }
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: init.identifier });
        await evaluate(mountSpinner);
        // The HTML parser may replace the early head; install again after the fixture mounts and verify cancellation.
        await evaluate(
            `document.head.appendChild(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(css)}}))`
        );
        await sleep(750);
        const activeAnimations = await evaluate(
            'document.getAnimations().filter(a => a instanceof CSSAnimation).map(a => a.animationName)'
        );
        const prefix = {
            spinner: 'Spinner__',
            shimmer: 'Shimmer__',
            dot: 'StatusDot__',
            progress: 'progress-loader-',
            mascot: 'CornerMascot__',
        }[name];
        if ((name === 'all' && activeAnimations.length) || (prefix && activeAnimations.some(a => a.startsWith(prefix))))
            throw new Error(`Ablation ${name} left animations running: ${activeAnimations}`);
        trace = [];
        const before = Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        await send('Tracing.start', {
            categories: 'devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing',
            options: 'record-as-much-as-possible',
        });
        await send('Profiler.start');
        await sleep(Number(seconds) * 1000);
        const { profile } = await send('Profiler.stop');
        const after = Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        const done = new Promise(r => {
            completed = r;
        });
        await send('Tracing.end');
        await done;
        const duration = after.Timestamp - before.Timestamp;
        const measuredTrace = trace.filter(e => e.ts >= before.Timestamp * 1e6 && e.ts <= after.Timestamp * 1e6);
        const sum = n =>
            measuredTrace.filter(e => e.name === n && e.ph === 'X').reduce((s, e) => s + (e.dur ?? 0), 0) /
            1000 /
            duration;
        const count = n => measuredTrace.filter(e => e.name === n).length;
        const suppressed = await evaluate(
            '({ringWrites:window.__ablationRingWrites,clockTicks:window.__ablationClockTicks})'
        );
        if ((name === 'ring' || name === 'all') && !suppressed.ringWrites) throw new Error('No ring writes suppressed');
        if ((name === 'clocks' || name === 'all') && !suppressed.clockTicks)
            throw new Error('No clock ticks suppressed');
        const row = {
            repeat,
            name,
            activeAnimations,
            suppressed,
            seconds: duration,
            scriptMs: ((after.ScriptDuration - before.ScriptDuration) * 1000) / duration,
            taskMs: ((after.TaskDuration - before.TaskDuration) * 1000) / duration,
            styleMs: ((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000) / duration,
            layoutMs: ((after.LayoutDuration - before.LayoutDuration) * 1000) / duration,
            paintMs: sum('Paint'),
            styles: (after.RecalcStyleCount - before.RecalcStyleCount) / duration,
            layouts: (after.LayoutCount - before.LayoutCount) / duration,
            paints: count('Paint') / duration,
            drawFrames: count('DrawFrame') / duration,
            beginFrames: count('BeginFrame') / duration,
        };
        results.push(row);
        await fs.writeFile(`${out}/${repeat}-${name}.trace.json`, JSON.stringify({ traceEvents: trace }));
        await fs.writeFile(`${out}/${repeat}-${name}.cpuprofile`, JSON.stringify(profile));
        await fs.writeFile(`${out}/results.json`, JSON.stringify(results, null, 2));
        console.log(JSON.stringify(row));
    }
ws.close();
