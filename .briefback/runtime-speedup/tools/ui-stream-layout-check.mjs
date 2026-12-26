// Run after ui-stream-bench.mjs with repeats=0, to seed the two long fixture histories without measuring.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const targets = await (await fetch('http://127.0.0.1:9398/json')).json();
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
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
await evaluate(
    `(()=>{const b=window.__streamBench;b.ui.openChat('c-1');b.streams[0].upsert(b.live);b.project.runs.set('r-orch-1',{...b.project.runs.get('r-orch-1'),status:'running'});})()`
);
await wait(600);
await evaluate(
    `(()=>{window.__layoutBench={};const live=document.querySelector('[data-message-id="bench-live"]');let scroll=live.parentElement;while(scroll&&!['auto','scroll'].includes(getComputedStyle(scroll).overflowY))scroll=scroll.parentElement;if(!scroll)throw new Error('Missing scrollport');Object.defineProperty(window.__layoutBench,'scroll',{get:()=>{let s=document.querySelector('[data-message-id=bench-live]').parentElement;while(s&&!['auto','scroll'].includes(getComputedStyle(s).overflowY))s=s.parentElement;return s}});window.__layoutBench.live=live;window.__layoutBench.blocks=()=>[...document.querySelectorAll('[data-message-id="bench-live"] [class~=\"streamdown:root\"] > [data-streamdown]')];window.__layoutBench.geometry=()=>{const b=window.__layoutBench;return {height:b.scroll.scrollHeight,boxes:b.blocks().map(e=>{const r=e.getBoundingClientRect();return {height:r.height,top:r.top+b.scroll.scrollTop-b.scroll.getBoundingClientRect().top}})}};window.__layoutBench.anchor=()=>{const b=window.__layoutBench;const top=b.scroll.getBoundingClientRect().top;const list=b.blocks();const index=list.findIndex(e=>e.getBoundingClientRect().bottom>top+1);return {index,y:list[index]?.getBoundingClientRect().top-top}};})()`
);
const summaries = [];
async function compareGeometry(label) {
    const before = await evaluate('window.__layoutBench.geometry()');
    const contained = await evaluate(
        `[...document.querySelectorAll('[data-message-id=bench-live] [style]')].filter(e=>e.style.contentVisibility==='auto').length`
    );
    if (process.env.CLOWDY_LAYOUT_EXPECT_CONTAINED !== '0') assert(contained >= 90);
    await evaluate(
        `document.querySelectorAll('[data-message-id=bench-live] [style]').forEach(e=>{if(e.style.contentVisibility==='auto')e.style.contentVisibility='visible'})`
    );
    await wait(100);
    const after = await evaluate('window.__layoutBench.geometry()');
    await fs.writeFile(
        '/tmp/clowdy-ui-speedup/layout-diagnostic.json',
        JSON.stringify({ label, before, after }, null, 2)
    );
    assert.equal(before.boxes.length, after.boxes.length);
    const maxHeight = Math.max(...before.boxes.map((b, i) => Math.abs(b.height - after.boxes[i].height)));
    const maxTop = Math.max(...before.boxes.map((b, i) => Math.abs(b.top - after.boxes[i].top)));
    assert(Math.abs(before.height - after.height) <= 1, `${label}: scroll height ${before.height}/${after.height}`);
    assert(maxHeight <= 1, `${label}: block height delta ${maxHeight}`);
    assert(maxTop <= 1, `${label}: block position delta ${maxTop}`);
    summaries.push({ label, contained, scrollHeight: before.height, maxHeight, maxTop });
}
await compareGeometry('initial');
const point = await evaluate(
    `(()=>{const r=window.__layoutBench.scroll.getBoundingClientRect();return {x:r.left+10,y:r.top+100}})()`
);
await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: -200 });
await wait(150);
await evaluate(`(()=>{const b=window.__layoutBench;b.scroll.scrollTop=b.geometry().boxes[80].top+7})()`);
await wait(100);
const anchor = await evaluate('window.__layoutBench.anchor()');
assert.equal(anchor.index, 80, 'The fixture must really be reading the middle of the answer');
await evaluate(`window.__streamBench.ui.openChat('c-2')`);
await wait(200);
await evaluate(`window.__streamBench.ui.openChat('c-1')`);
await wait(600);
const restored = await evaluate('window.__layoutBench.anchor()');
await fs.writeFile(
    '/tmp/clowdy-ui-speedup/anchor-diagnostic.json',
    JSON.stringify({ anchor, restored, height: await evaluate('window.__layoutBench.scroll.scrollHeight') }, null, 2)
);
assert.equal(anchor.index, restored.index);
assert(Math.abs(anchor.y - restored.y) <= 2);
summaries.push({ label: 'chat return', anchor, restored });
await evaluate(
    `(()=>{const b=window.__streamBench;b.streams[0].upsert({...b.live,body:{...b.live.body,text:b.live.body.text+' New words'.repeat(200)}})})()`
);
await wait(250);
await compareGeometry('growth while reading above');
// The block being read stays where it is while the column gets narrower and wider under the reader.
const reading = await evaluate('window.__layoutBench.anchor()');
for (const width of [1300, 1200, 1100]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 868, deviceScaleFactor: 1, mobile: false });
    await wait(400);
    const now = await evaluate(
        `(()=>{const b=window.__layoutBench;return b.blocks()[${reading.index}].getBoundingClientRect().top-b.scroll.getBoundingClientRect().top})()`
    );
    assert(Math.abs(now - reading.y) <= 3, `reading position at ${width}: ${reading.y} became ${now}`);
}
summaries.push({ label: 'reading position through a resize', reading });
// The blocks are contained again once the width has held still.
await wait(500);
await compareGeometry('resized');
await send('Emulation.clearDeviceMetricsOverride');
await wait(500);
await evaluate(
    `(()=>{const b=window.__streamBench;b.streams[0].upsert({...b.live,body:{...b.live.body,done:true}})})()`
);
await wait(300);
const leftover = await evaluate(
    `[...document.querySelectorAll('[data-message-id=bench-live] [style]')].filter(e=>e.style.contentVisibility==='auto').length`
);
assert.equal(leftover, 0);
summaries.push({ label: 'completed', contained: leftover });
await fs.writeFile('/tmp/clowdy-ui-speedup/stream-layout-check.json', JSON.stringify(summaries, null, 2));
console.log('Passed: exact block and scroll heights, chat reading-position restoration, resize, completion cleanup');
ws.close();
