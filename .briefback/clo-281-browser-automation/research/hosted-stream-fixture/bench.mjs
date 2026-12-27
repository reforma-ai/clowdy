// CLO-1013 benchmark: polled full JPEG frames (current hosted.ts shape) versus
// compositor-pushed screencast JPEG frames with latest-only delivery.
// Runs inside the disposable Chromium fixture container. One scenario per process.
//
//   --path=poll|stream  --scenario=idle|scroll|motion|click|click-motion|slow
//   --duration=ms  --slow=ms (viewer processing delay per frame)  --clicks=n  --out=file
//
// The daemon and the viewer run in this one Node process and talk over loopback
// HTTP (poll) or WebSocket (stream). Wire bytes are the viewer socket's bytesRead,
// so they include HTTP headers, WebSocket framing and every reply. CPU is this process
// plus the Chromium process tree from /proc. Both paths share one clock.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, createServer, request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import jpeg from 'jpeg-js';

const args = Object.fromEntries(
    process.argv.slice(2).map(arg => {
        const [key, ...rest] = arg.replace(/^--/, '').split('=');
        return [key, rest.length ? rest.join('=') : true];
    })
);
const PATH_KIND = args.path ?? 'poll';
const SCENARIO = args.scenario ?? 'idle';
const DURATION = Number(args.duration ?? 5000);
const SLOW_MS = Number(args.slow ?? 0);
const CLICKS = Number(args.clicks ?? 20);
const SETTLE_MS = 350; // the current viewer waits this long after each request settles
const VIEW = { width: 800, height: 600 };
const TOLERANCE = 28;
const COLORS = { a: [33, 66, 99], b: [200, 60, 40] };
const CLK_TCK = 100;
const HEADER_BYTES = 12; // stream frame header: u32 sequence, f64 capture time

const QUERY = {
    idle: '',
    scroll: 'scroll=1',
    motion: 'motion=1',
    click: 'click=1',
    'click-motion': 'click=1&motion=1',
    slow: 'click=1&motion=1',
}[SCENARIO];
if (QUERY === undefined) throw new Error(`unknown scenario ${SCENARIO}`);

// ---- fixture page -------------------------------------------------------------
const paragraphs = Array.from({ length: 400 }, (_, index) => {
    const words = Array.from({ length: 28 }, (_, word) => `w${(index * 31 + word * 17) % 997}`);
    return `<p>Paragraph ${index}: ${words.join(' ')}. Sentence text keeps the JPEG encoder busy with glyph edges.</p>`;
}).join('\n');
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
const ind = document.getElementById('ind');
let clicks = 0;
if (q.has('click')) addEventListener('click', () => { clicks++; ind.style.background = clicks % 2 ? 'rgb(200,60,40)' : 'rgb(33,66,99)'; });
if (q.has('scroll')) addEventListener('scroll', () => { ind.style.background = scrollY > 0 ? 'rgb(200,60,40)' : 'rgb(33,66,99)'; });
if (q.has('motion')) {
  document.body.classList.add('motion');
  const box = document.getElementById('box'); const t0 = performance.now();
  const step = () => { const t = (performance.now() - t0) / 1000;
    box.style.transform = 'translate(' + (400 + 340 * Math.sin(t * 2.1)) + 'px,' + (300 + 200 * Math.cos(t * 1.7)) + 'px)';
    requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
</script>`;

const site = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/page') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(PAGE_HTML);
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const PAGE = `http://localhost:${site.address().port}/page?${QUERY}`;

// ---- minimal CDP client -------------------------------------------------------
async function connect(endpoint) {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    let seq = 0;
    const pending = new Map();
    const handlers = new Map();
    socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== undefined) {
            const request = pending.get(message.id);
            if (!request) return;
            pending.delete(message.id);
            if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
            else request.resolve(message.result);
            return;
        }
        handlers.get(`${message.sessionId}:${message.method}`)?.(message.params);
    });
    return {
        send(method, params = {}, sessionId) {
            const id = ++seq;
            return new Promise((resolve, reject) => {
                pending.set(id, { method, resolve, reject });
                socket.send(JSON.stringify({ id, method, params, sessionId }));
            });
        },
        on(sessionId, method, handler) {
            handlers.set(`${sessionId}:${method}`, handler);
        },
        once(sessionId, method) {
            return new Promise(resolve => {
                const key = `${sessionId}:${method}`;
                handlers.set(key, params => {
                    handlers.delete(key);
                    resolve(params);
                });
            });
        },
        close() {
            const closed = once(socket, 'close');
            socket.close();
            return closed;
        },
    };
}

// ---- CPU accounting -----------------------------------------------------------
async function treeJiffies(rootPid) {
    const procs = new Map();
    for (const entry of await readdir('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            procs.set(Number(entry), { ppid: Number(fields[1]), jiffies: Number(fields[11]) + Number(fields[12]) });
        } catch {
            // The process exited while we read it.
        }
    }
    const tree = new Set([rootPid]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const [pid, info] of procs) {
            if (!tree.has(pid) && tree.has(info.ppid)) {
                tree.add(pid);
                grew = true;
            }
        }
    }
    let total = 0;
    for (const pid of tree) total += procs.get(pid)?.jiffies ?? 0;
    return { total, processes: tree.size };
}

// ---- launch Chromium like the hosted launcher ----------------------------------
const profile = await mkdtemp('/tmp/clo1013-profile-');
const browser = spawn(
    '/usr/lib/chromium/chromium-headless-shell',
    [
        '--headless',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `--window-size=${VIEW.width},${VIEW.height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        // Same viewport for both paths: without this, the page's scrollbar trims the visible rect.
        '--hide-scrollbars',
        'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
);
const exited = once(browser, 'exit');
const endpoint = await Promise.race([
    new Promise(resolve => {
        let log = '';
        browser.stderr.setEncoding('utf8').on('data', chunk => {
            log += chunk;
            const match = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
            if (match) resolve(match[1]);
        });
    }),
    exited.then(([code, signal]) => {
        throw new Error(`browser exited during start (${code ?? signal})`);
    }),
]);

const cdp = await connect(endpoint);
const { targetInfos } = await cdp.send('Target.getTargets');
const targetInfo = targetInfos.find(info => info.type === 'page');
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true });
await cdp.send('Page.enable', {}, sessionId);
const loaded = cdp.once(sessionId, 'Page.loadEventFired');
await cdp.send('Page.navigate', { url: PAGE }, sessionId);
await loaded;
await sleep(500);

// ---- input on the daemon side (never waits for frames) --------------------------
async function visibleRect() {
    const { cssVisualViewport } = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
    return cssVisualViewport;
}
async function dispatchClick() {
    const visible = await visibleRect();
    const mouse = {
        x: Math.min(visible.clientWidth - 1, 0.5 * visible.clientWidth),
        y: Math.min(visible.clientHeight - 1, 0.5 * visible.clientHeight),
        button: 'left',
        clickCount: 1,
    };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...mouse }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...mouse }, sessionId);
}
async function dispatchWheel(deltaY) {
    const visible = await visibleRect();
    await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseWheel', x: visible.clientWidth / 2, y: visible.clientHeight / 2, deltaX: 0, deltaY },
        sessionId
    );
}

// ---- viewer helpers -----------------------------------------------------------
const decodeFrame = bytes => jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
function matches(decoded, rgb) {
    // Average a 20x20 block inside the 100x100 indicator at the top-left.
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = 40; y < 60; y++)
        for (let x = 40; x < 60; x++) {
            const index = (y * decoded.width + x) * 4;
            sum[0] += decoded.data[index];
            sum[1] += decoded.data[index + 1];
            sum[2] += decoded.data[index + 2];
            n++;
        }
    return sum.every((total, i) => Math.abs(total / n - rgb[i]) <= TOLERANCE);
}
function summarize(values) {
    const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!finite.length) return null;
    const at = p => Number(finite[Math.min(finite.length - 1, Math.floor((p / 100) * finite.length))].toFixed(1));
    return { n: finite.length, p50: at(50), p90: at(90), max: at(100) };
}

// ---- measurements -----------------------------------------------------------
const stats = {
    captured: 0, // frames the daemon obtained from Chromium
    delivered: 0, // frames the viewer received
    dropped: 0, // stream: captured frames replaced before they were sent
    maxPending: 0, // stream: pending slot occupancy (bounded at one)
    wireBytes: 0, // viewer socket bytes read
    payloadBytes: 0, // poll: JSON body bytes; stream: binary message bytes
    jpegBytes: 0, // raw JPEG bytes delivered
    ages: [], // capture to viewer processing (ms)
    decodeMs: [],
    captureMs: [],
    inputRtt: [],
    clickToFrame: [],
};

const startCpu = process.cpuUsage();
const startTree = await treeJiffies(browser.pid);
const startedAt = performance.now();

// ---- path: poll (current hosted.ts shape) -------------------------------------
async function runPoll() {
    let lastCapturedAt = 0;
    const server = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (request.url === '/input') {
            if (body.action === 'click') await dispatchClick();
            else await dispatchWheel(body.deltaY);
            response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
            return;
        }
        // The four CDP calls hosted.ts makes for each frame.
        const started = performance.now();
        await cdp.send('Target.getTargetInfo', { targetId: targetInfo.targetId });
        await cdp.send('Page.getNavigationHistory', {}, sessionId);
        const visible = await visibleRect();
        const { data } = await cdp.send(
            'Page.captureScreenshot',
            {
                format: 'jpeg',
                quality: 65,
                captureBeyondViewport: false,
                clip: {
                    x: visible.pageX,
                    y: visible.pageY,
                    width: visible.clientWidth,
                    height: visible.clientHeight,
                    scale: 1,
                },
            },
            sessionId
        );
        lastCapturedAt = performance.now();
        stats.captured++;
        stats.captureMs.push(lastCapturedAt - started);
        const reply = JSON.stringify({
            frame: { jpeg: data, url: PAGE, controls: { canGoBack: false, canGoForward: false, viewport: null } },
        });
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(reply) });
        response.end(reply);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;

    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    let socket;
    const post = (route, body) =>
        new Promise((resolve, reject) => {
            const req = httpRequest(
                {
                    host: '127.0.0.1',
                    port,
                    path: route,
                    method: 'POST',
                    agent,
                    headers: { 'content-type': 'application/json' },
                },
                response => {
                    const chunks = [];
                    response.on('data', chunk => chunks.push(chunk));
                    response.on('end', () => resolve(Buffer.concat(chunks)));
                    response.on('error', reject);
                }
            );
            req.on('socket', s => (socket = s));
            req.on('error', reject);
            req.end(body);
        });

    // One viewer request: returns the decoded-later JPEG bytes and receipt time.
    async function pollOnce() {
        // The keep-alive socket appears with the first request, so its counter starts at zero.
        const before = socket ? socket.bytesRead : 0;
        const body = await post('/frame', '{}');
        const received = performance.now();
        stats.wireBytes += socket.bytesRead - before;
        const { frame } = JSON.parse(body);
        stats.delivered++;
        stats.payloadBytes += body.length;
        const bytes = Buffer.from(frame.jpeg, 'base64');
        stats.jpegBytes += bytes.length;
        stats.ages.push(received - lastCapturedAt);
        return { bytes, received };
    }

    const deadline = performance.now() + DURATION;
    if (['idle', 'scroll', 'motion'].includes(SCENARIO)) {
        const wheel =
            SCENARIO === 'scroll'
                ? setInterval(() => void post('/input', JSON.stringify({ action: 'wheel', deltaY: 100 })), 100)
                : undefined;
        while (performance.now() < deadline) {
            await pollOnce();
            if (SLOW_MS) await sleep(SLOW_MS);
            await sleep(SETTLE_MS);
        }
        clearInterval(wheel);
    } else if (SCENARIO === 'click' || SCENARIO === 'click-motion') {
        for (let index = 0; index < CLICKS; index++) {
            const rgb = index % 2 === 0 ? COLORS.b : COLORS.a; // the indicator toggles per click
            await sleep(400);
            const t0 = performance.now();
            const rttStart = t0;
            await post('/input', JSON.stringify({ action: 'click' }));
            stats.inputRtt.push(performance.now() - rttStart);
            let found = Infinity;
            for (let attempt = 0; attempt < 30 && found === Infinity; attempt++) {
                const { bytes, received } = await pollOnce();
                const decodeStart = performance.now();
                const matched = matches(decodeFrame(bytes), rgb);
                stats.decodeMs.push(performance.now() - decodeStart);
                if (matched) found = received - t0;
                else await sleep(SETTLE_MS);
            }
            stats.clickToFrame.push(found);
        }
    } else if (SCENARIO === 'slow') {
        // Clicks run beside the frame poll and measure input round trips while a frame is in flight.
        const clicker = setInterval(async () => {
            const t0 = performance.now();
            await post('/input', JSON.stringify({ action: 'click' }));
            stats.inputRtt.push(performance.now() - t0);
        }, 1000);
        while (performance.now() < deadline) {
            await pollOnce();
            await sleep(SLOW_MS);
            await sleep(SETTLE_MS);
        }
        clearInterval(clicker);
    }
    agent.destroy();
    server.close();
}

// ---- path: stream (compositor frames pushed as binary) ------------------------
async function runStream() {
    const http = createServer();
    const wss = new WebSocketServer({ server: http, path: '/stream' });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const port = http.address().port;

    let viewerSocket;
    let viewerBusy = false; // true from a send until the viewer's application-level ack
    let pending; // the newest captured frame not yet sent; the only buffered frame
    let sequence = 0;

    // Optional production knob: at most this many frames per second; the newest still waits in the one slot.
    const MAX_FPS = Number(args.maxfps ?? 0);
    let lastSentAt = -Infinity;
    const flush = () => {
        if (!viewerSocket || viewerBusy || !pending) return;
        if (MAX_FPS && performance.now() - lastSentAt < 1000 / MAX_FPS) return;
        lastSentAt = performance.now();
        const header = Buffer.alloc(HEADER_BYTES);
        header.writeUInt32BE(pending.seq, 0);
        header.writeDoubleBE(pending.capturedAt, 4);
        const message = Buffer.concat([header, pending.bytes]);
        viewerSocket.send(message, { binary: true });
        stats.payloadBytes += message.length;
        stats.jpegBytes += pending.bytes.length;
        pending = undefined;
        viewerBusy = true;
    };
    // Retry once the wire drains: the viewer's ack never waits on a frame write.
    const flushTimer = setInterval(flush, 2);

    wss.on('connection', socket => {
        viewerSocket = socket;
        viewerBusy = false;
        socket.on('message', async (data, isBinary) => {
            if (isBinary) return;
            const message = JSON.parse(data.toString());
            if (message.t === 'ack') {
                viewerBusy = false; // a viewer frame ack, not a Chromium ack
                flush();
                return;
            }
            // Input is dispatched straight away and is not gated by frame acks.
            if (message.t === 'click') await dispatchClick();
            else if (message.t === 'wheel') await dispatchWheel(message.deltaY);
            socket.send(JSON.stringify({ t: 'ok', id: message.id }));
        });
    });

    // Chromium pushes frames. Each is acknowledged at once so the compositor keeps producing.
    cdp.on(sessionId, 'Page.screencastFrame', params => {
        stats.captured++;
        cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId);
        if (pending) stats.dropped++;
        pending = { seq: ++sequence, bytes: Buffer.from(params.data, 'base64'), capturedAt: performance.now() };
        stats.maxPending = Math.max(stats.maxPending, 1);
        flush();
    });
    await cdp.send(
        'Page.startScreencast',
        { format: 'jpeg', quality: 65, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: 1 },
        sessionId
    );

    // Viewer.
    const viewer = new WebSocket(`ws://127.0.0.1:${port}/stream`);
    await once(viewer, 'open');
    let waiting; // { rgb, resolve } while a click's frame is awaited
    let inputId = 0;
    const replies = new Map();
    viewer.on('message', (data, isBinary) => {
        if (!isBinary) {
            const message = JSON.parse(data.toString());
            replies.get(message.id)?.();
            return;
        }
        const received = performance.now();
        const capturedAt = data.readDoubleBE(4);
        const bytes = data.subarray(HEADER_BYTES);
        stats.delivered++;
        stats.ages.push(received - capturedAt);
        const handle = () => {
            if (waiting) {
                const decodeStart = performance.now();
                const matched = matches(decodeFrame(bytes), waiting.rgb);
                stats.decodeMs.push(performance.now() - decodeStart);
                if (matched) {
                    waiting.resolve(received);
                    waiting = undefined;
                }
            }
            viewer.send(JSON.stringify({ t: 'ack' }));
        };
        if (SLOW_MS) setTimeout(handle, SLOW_MS);
        else handle();
    });
    const sendInput = message =>
        new Promise(resolve => {
            const id = ++inputId;
            replies.set(id, () => {
                replies.delete(id);
                resolve();
            });
            viewer.send(JSON.stringify({ ...message, id }));
        });

    const readWire = () => viewer._socket.bytesRead;
    const wireStart = readWire();
    const deadline = performance.now() + DURATION;
    if (['idle', 'scroll', 'motion'].includes(SCENARIO)) {
        const wheel = SCENARIO === 'scroll' ? setInterval(() => void sendInput({ t: 'wheel', deltaY: 100 }), 100) : undefined;
        while (performance.now() < deadline) await sleep(50);
        clearInterval(wheel);
    } else if (SCENARIO === 'click' || SCENARIO === 'click-motion') {
        for (let index = 0; index < CLICKS; index++) {
            const rgb = index % 2 === 0 ? COLORS.b : COLORS.a;
            await sleep(400);
            const t0 = performance.now();
            const frame = new Promise(resolve => (waiting = { rgb, resolve }));
            await sendInput({ t: 'click' });
            stats.inputRtt.push(performance.now() - t0);
            const at = await Promise.race([frame, sleep(3000).then(() => Infinity)]);
            waiting = undefined;
            stats.clickToFrame.push(at - t0);
        }
    } else if (SCENARIO === 'slow') {
        const clicker = setInterval(async () => {
            const t0 = performance.now();
            await sendInput({ t: 'click' });
            stats.inputRtt.push(performance.now() - t0);
        }, 1000);
        while (performance.now() < deadline) await sleep(50);
        clearInterval(clicker);
    }
    stats.wireBytes += readWire() - wireStart;
    clearInterval(flushTimer);
    viewer.close();
    wss.close();
    http.close();
}

if (PATH_KIND === 'poll') await runPoll();
else await runStream();

const elapsedMs = performance.now() - startedAt;
const endCpu = process.cpuUsage(startCpu);
const endTree = await treeJiffies(browser.pid);
const chromiumCpuMs = ((endTree.total - startTree.total) * 1000) / CLK_TCK;
const seconds = elapsedMs / 1000;
const harnessCpuMs = (endCpu.user + endCpu.system) / 1000;

const out = {
    path: PATH_KIND,
    scenario: SCENARIO,
    slowMs: SLOW_MS,
    elapsedMs: Math.round(elapsedMs),
    wireBytes: stats.wireBytes,
    wireBytesPerSec: Math.round(stats.wireBytes / seconds),
    payloadBytes: stats.payloadBytes,
    jpegBytes: stats.jpegBytes,
    framingOverheadPct: stats.jpegBytes
        ? Number((((stats.payloadBytes - stats.jpegBytes) / stats.jpegBytes) * 100).toFixed(1))
        : null,
    captured: stats.captured,
    delivered: stats.delivered,
    deliveredPerSec: Number((stats.delivered / seconds).toFixed(2)),
    dropped: stats.dropped,
    maxPending: stats.maxPending,
    cpuPct: {
        harness: Number((harnessCpuMs / elapsedMs * 100).toFixed(1)),
        chromium: Number((chromiumCpuMs / elapsedMs * 100).toFixed(1)),
    },
    chromiumProcesses: endTree.processes,
    ageMs: summarize(stats.ages),
    captureMs: summarize(stats.captureMs),
    decodeMs: summarize(stats.decodeMs),
    inputRttMs: summarize(stats.inputRtt),
    clickToFrameMs: summarize(stats.clickToFrame),
    clickMisses: stats.clickToFrame.filter(value => !Number.isFinite(value)).length,
};
const line = JSON.stringify(out);
console.log(line);
if (args.out) await writeFile(args.out, `${line}\n`, { flag: 'a' });

await cdp.close();
browser.kill();
await exited;
site.close();
await rm(profile, { recursive: true, force: true });
process.exit(0);
