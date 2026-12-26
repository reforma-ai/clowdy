// Verify sampled motion, reduced motion changes, hidden windows, and offscreen effects in the isolated fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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
const ev = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
await send('Page.navigate', { url: 'http://127.0.0.1:5397/?fixtures=static&chat=c-1' });
while (!(await ev('!!window.__clowdy?.root && !!document.querySelector("[data-chat-composer]")'))) await wait(100);
await wait(1000);
const results = {};
const state = () =>
    ev(
        `({animations:document.getAnimations().filter(a=>a instanceof CSSAnimation).map(a=>({name:a.animationName,state:a.playState,time:a.currentTime})),ring:document.querySelector('[data-ring-angle]')?.getAttribute('data-ring-angle')})`
    );
results.visible = await state();
await wait(300);
results.visibleLater = await state();
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
await wait(300);
results.reduce = await state();
await wait(300);
results.reduceLater = await state();
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
await wait(300);
results.resumed = await state();
await wait(300);
results.resumedLater = await state();
await ev(
    `Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))`
);
await wait(300);
results.hidden = await state();
await wait(300);
results.hiddenLater = await state();
await ev(`delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))`);
await ev(
    `window.__offscreen=document.head.appendChild(Object.assign(document.createElement('style'),{textContent:'[class*="Shimmer__root"],[class*="Spinner__root"],[class*="StatusDot__dot"],[class*="WorkingIndicator__root"],[class*="CornerMascot__host"],[class*="ComposerSurface__surface"] {position:fixed!important;left:-10000px!important;top:0!important}'}))`
);
await wait(500);
results.offscreen = await state();
await wait(300);
results.offscreenLater = await state();
await ev('window.__offscreen.remove()');
await ev(
    `window.__hideMotion=document.head.appendChild(Object.assign(document.createElement('style'),{textContent:'[class*="Shimmer__root"],[class*="Spinner__root"],[class*="StatusDot__dot"],[class*="WorkingIndicator__root"],[class*="CornerMascot__host"] {display:none!important}'}))`
);
await wait(300);
await ev('window.__hideMotion.remove()');
await wait(300);
results.shownAgain = await state();
await wait(300);
results.shownAgainLater = await state();
const times = state => state.animations.map(a => Math.round(a.time));
assert(results.visible.animations.length > 0);
assert.notDeepEqual(times(results.visible), times(results.visibleLater));
assert(results.visible.animations.every(a => a.state === 'paused'));
assert.equal(results.reduce.animations.length, 0);
assert.equal(results.reduce.ring, results.reduceLater.ring);
assert(results.resumed.animations.length > 0);
assert.notDeepEqual(times(results.resumed), times(results.resumedLater));
const pieces = results.resumed.animations.filter(a => a.name.startsWith('WorkingIndicator__'));
assert.equal(pieces.length, 3);
assert(Math.max(...pieces.map(a => a.time)) - Math.min(...pieces.map(a => a.time)) < 20);
assert.deepEqual(times(results.hidden), times(results.hiddenLater));
assert.equal(results.hidden.ring, results.hiddenLater.ring);
assert.deepEqual(times(results.offscreen), times(results.offscreenLater));
assert.equal(results.offscreen.ring, results.offscreenLater.ring);
assert(results.shownAgain.animations.length > 0);
assert(
    results.shownAgain.animations.every(a => a.state === 'paused'),
    'Restored CSS effects must remain on the shared clock'
);
assert.notDeepEqual(times(results.shownAgain), times(results.shownAgainLater));
console.log('Passed: live sampling, reduced motion, hidden windows, offscreen effects, hide/show restoration');
await fs.writeFile('/tmp/clowdy-ui-speedup/lifecycle.json', JSON.stringify(results, null, 2));
ws.close();
