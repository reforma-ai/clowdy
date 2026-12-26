// Capture equal phases, both themes, from the original and final fixture builds. Port 9398 must be an isolated Electron window.
import fs from 'node:fs/promises';
import { mountSpinner } from './ui-fixture-effects.mjs';
const out = process.argv[2] ?? '/tmp/clowdy-ui-speedup/visual';
await fs.mkdir(out, { recursive: true });
const pages = await (await fetch('http://127.0.0.1:9398/json')).json();
const ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
await new Promise(r => (ws.onopen = r));
let id = 0;
const jobs = new Map();
ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
        const j = jobs.get(m.id);
        jobs.delete(m.id);
        m.error ? j.reject(m.error) : j.resolve(m.result);
    }
};
const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
        jobs.set(++id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });
const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
await send('Emulation.clearDeviceMetricsOverride');
for (const [build, port] of [
    ['before', 5396],
    ['after', 5397],
])
    for (const theme of ['light', 'dark']) {
        await send('Emulation.setEmulatedMedia', {
            features: [
                { name: 'prefers-color-scheme', value: theme },
                { name: 'prefers-reduced-motion', value: 'no-preference' },
            ],
        });
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?fixtures=static&chat=c-1` });
        for (
            let i = 0;
            !(await evaluate('!!window.__clowdy?.root && !!document.querySelector("[data-chat-composer]")'));
            i++
        ) {
            if (i > 100) throw new Error('Fixture failed');
            await wait(100);
        }
        await wait(500);
        await evaluate(mountSpinner);
        await wait(1200);
        await evaluate(
            `document.documentElement.classList.toggle('dark',${theme === 'dark'});document.activeElement?.blur()`
        );
        await wait(300);
        await evaluate(
            `Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));document.querySelectorAll('[data-ring-angle]').forEach(c=>c.setAttribute('data-ring-angle','90deg'));document.getAnimations().forEach(a=>{a.pause();a.currentTime=800});const input=document.querySelector('[contenteditable="true"][role="textbox"]');if(input)input.textContent='Draft reply'`
        );
        await wait(100);
        const { data } = await send('Page.captureScreenshot');
        await fs.writeFile(`${out}/${build}-${theme}.png`, Buffer.from(data, 'base64'));
    }
ws.close();
