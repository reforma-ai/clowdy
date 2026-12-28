// CLO-1018 picture source: captures lossless PNG frames of the fixture page (same markup and clip as
// bench.mjs) from the disposable Chromium, for offline encoding with ffmpeg. Picture only, no transport.
//   node capture-frames.mjs --mode=motion|static --frames=N --out=/out/dir
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';

const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.replace(/^--/, '').split('=')));
const MODE = args.mode ?? 'motion';
const FRAMES = Number(args.frames ?? 150);
const OUT = args.out;
const paragraphs = Array.from({ length: 400 }, (_, index) => {
    const words = Array.from({ length: 28 }, (_, word) => `w${(index * 31 + word * 17) % 997}`);
    return `<p>Paragraph ${index}: ${words.join(' ')}. Sentence text keeps the JPEG encoder busy with glyph edges.</p>`;
}).join('\n');
// Same markup as bench.mjs PAGE_HTML (the indicator and motion box are unused by this picture test).
const PAGE_HTML = `<!doctype html><meta charset=utf-8><title>CLO-1013 fixture</title>
<style>
html,body{margin:0;background:#fff;font:14px/1.5 'Liberation Sans',sans-serif;color:#222}
main{padding:12px 16px;width:768px;padding-left:120px}
p{margin:0 0 8px}
#ind{position:fixed;left:0;top:0;width:100px;height:100px;background:rgb(33,66,99)}
#box{position:fixed;left:0;top:0;width:60px;height:60px;background:rgb(200,120,30);border-radius:8px;display:none}
body.motion #box{display:block}
</style>
<div id=ind></div><div id=box></div>
<main>${paragraphs}</main>
<script>
const q = new URLSearchParams(location.search);
if (q.has('motion')) {
  document.body.classList.add('motion');
  const box = document.getElementById('box'); const t0 = performance.now();
  const step = () => { const t = (performance.now() - t0) / 1000;
    box.style.transform = 'translate(' + (400 + 340 * Math.sin(t * 2.1)) + 'px,' + (300 + 200 * Math.cos(t * 1.7)) + 'px)';
    requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
</script>`;
const site = createServer((request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE_HTML));
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const profile = await mkdtemp('/tmp/clo1018-capture-');
const browser = spawn('/usr/lib/chromium/chromium-headless-shell', [
    '--headless', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--window-size=800,600', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--hide-scrollbars', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const endpoint = await new Promise(resolve => {
    let log = '';
    browser.stderr.setEncoding('utf8').on('data', chunk => {
        log += chunk;
        const match = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
        if (match) resolve(match[1]);
    });
});
const socket = new WebSocket(endpoint);
await once(socket, 'open');
let seq = 0;
const pending = new Map();
socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
});
const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
const { targetInfos } = await send('Target.getTargets');
const target = targetInfos.find(info => info.type === 'page');
const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
await send('Page.enable', {}, sessionId);
const loaded = new Promise(resolve => {
    socket.addEventListener('message', function onMessage({ data }) {
        const message = JSON.parse(data);
        if (message.method === 'Page.loadEventFired' && message.sessionId === sessionId) {
            socket.removeEventListener('message', onMessage);
            resolve();
        }
    });
});
await send('Page.navigate', { url: `http://localhost:${site.address().port}/page?${MODE === 'motion' ? 'motion=1' : ''}` }, sessionId);
await loaded;
await sleep(600);
const timings = [];
for (let index = 0; index < FRAMES; index++) {
    // scroll mode: the worst case for inter-frame coding, every pixel of the page moves each frame.
    if (MODE === 'scroll') await send('Runtime.evaluate', { expression: 'window.scrollBy(0, 10)' }, sessionId);
    const started = performance.now();
    // The clip is in page coordinates: take the visual viewport, so a scrolled page captures what is visible.
    const { cssVisualViewport: view } = await send('Page.getLayoutMetrics', {}, sessionId);
    const { data } = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
        clip: { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale: 1 },
    }, sessionId);
    await writeFile(`${OUT}/frame-${String(index).padStart(4, '0')}.png`, Buffer.from(data, 'base64'));
    timings.push(Math.round(performance.now() - started));
    if (MODE === 'static') break;
}
console.log(JSON.stringify({ mode: MODE, frames: timings.length, captureMsMedian: timings.sort((a, b) => a - b)[Math.floor(timings.length / 2)] }));
socket.close();
browser.kill();
site.close();
await rm(profile, { recursive: true, force: true });
process.exit(0);
