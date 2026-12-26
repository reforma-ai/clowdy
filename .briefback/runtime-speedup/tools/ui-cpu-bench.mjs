// Untraced CPU sample, interleaved original daily (5396) and final daily (5397) fixture builds.
// node ui-cpu-bench.mjs <output.json> [CDP port=9398] [seconds=5] [repeats=3]
import fs from 'node:fs/promises';
import { mountSpinner } from './ui-fixture-effects.mjs';
const [output = '/tmp/clowdy-ui-speedup/cpu.json', port = '9398', seconds = '5', repeats = '3'] = process.argv.slice(2);
async function connect(url) {
    const ws = new WebSocket(url);
    await new Promise(r => (ws.onopen = r));
    let id = 0;
    const pending = new Map();
    ws.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        if (m.id) {
            const p = pending.get(m.id);
            pending.delete(m.id);
            m.error ? p.reject(m.error) : p.resolve(m.result);
        }
    };
    return {
        close: () => ws.close(),
        send: (method, params = {}) =>
            new Promise((resolve, reject) => {
                pending.set(++id, { resolve, reject });
                ws.send(JSON.stringify({ id, method, params }));
            }),
    };
}
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const browser = await connect(version.webSocketDebuggerUrl),
    page = await connect(targets.find(p => p.type === 'page').webSocketDebuggerUrl);
const evaluate = async expression => {
    const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
await page.send('Emulation.clearDeviceMetricsOverride');
await page.send('Emulation.setEmulatedMedia', {
    features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
});
await page.send('Performance.enable');
const rows = [];
for (let repeat = 0; repeat < Number(repeats); repeat++)
    for (const [name, url] of [
        ['before', 'http://127.0.0.1:5396/?fixtures=static&chat=c-1'],
        ['after', 'http://127.0.0.1:5397/?fixtures=static&chat=c-1'],
    ].filter(([name]) => !process.env.CLOWDY_CPU_VARIANT || process.env.CLOWDY_CPU_VARIANT === name)) {
        await page.send('Page.navigate', { url });
        for (
            let i = 0;
            !(await evaluate('!!window.__clowdy?.root && !!document.querySelector("[data-chat-composer]")'));
            i++
        ) {
            if (i > 100) throw new Error('Fixture failed to boot');
            await wait(100);
        }
        await wait(500);
        if (name === 'after' && process.env.CLOWDY_UI_BENCH_CSS)
            await evaluate(
                `document.head.appendChild(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(process.env.CLOWDY_UI_BENCH_CSS)}}))`
            );
        await evaluate(mountSpinner);
        await wait(1500);
        if (name === 'after' && process.env.CLOWDY_UI_BENCH_SCRIPT) {
            await evaluate(await fs.readFile(process.env.CLOWDY_UI_BENCH_SCRIPT, 'utf8'));
            await wait(500);
        }
        const a = await browser.send('SystemInfo.getProcessInfo');
        const ma = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        const start = performance.now();
        await wait(Number(seconds) * 1000);
        const b = await browser.send('SystemInfo.getProcessInfo');
        const mb = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        const wall = (performance.now() - start) / 1000;
        const types = {};
        for (const p of b.processInfo) {
            const old = a.processInfo.find(o => o.id === p.id);
            if (old) types[p.type] = (types[p.type] ?? 0) + ((p.cpuTime - old.cpuTime) / wall) * 100;
        }
        const result = {
            repeat,
            name,
            wallSeconds: wall,
            cpuPercent: types,
            scriptMsPerSecond: ((mb.ScriptDuration - ma.ScriptDuration) / wall) * 1000,
            taskMsPerSecond: ((mb.TaskDuration - ma.TaskDuration) / wall) * 1000,
            styleMsPerSecond: ((mb.RecalcStyleDuration - ma.RecalcStyleDuration) / wall) * 1000,
            layoutMsPerSecond: ((mb.LayoutDuration - ma.LayoutDuration) / wall) * 1000,
            layoutsPerSecond: (mb.LayoutCount - ma.LayoutCount) / wall,
        };
        rows.push(result);
        console.log(JSON.stringify(result));
        await fs.writeFile(output, JSON.stringify(rows, null, 2));
    }
page.close();
browser.close();
