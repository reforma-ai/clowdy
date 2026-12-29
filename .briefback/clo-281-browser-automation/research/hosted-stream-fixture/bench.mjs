// CLO-1013 / CLO-1018 benchmark: polled full JPEG frames (current hosted.ts shape) versus
// compositor-pushed screencast JPEG frames with latest-only delivery. Runs inside the disposable
// Chromium fixture container. One scenario per process.
//
//   --path=poll|stream        --scenario=idle|scroll|motion|click|click-motion|slow
//   --duration=ms             --slow=ms (viewer processing delay per frame)   --clicks=n
//   --every=N                 Chromium capture thinning: Page.startScreencast everyNthFrame (stream only, default 1)
//   --maxfps=F                send-side cap on delivered frames per second (stream only, default off)
//   --viewer=node|browser     node (default): the viewer is this Node process, which decodes nothing and
//                             measures wire bytes. browser: a second headless Chromium runs the viewer
//                             page, decodes natively with createImageBitmap, draws to a canvas and
//                             reports when each frame is painted (rAF).
//   --out=file                (host-side only; the driver captures stdout instead)
//
// Defaults reproduce the CLO-1013 baseline. Daemon, viewer and clicks run in this process, except
// the browser viewer, which is its own Chromium. Both share the epoch clock (performance.timeOrigin
// plus performance.now()), so browser-side paint times compare with daemon-side capture times.
// Wire bytes: node viewer = viewer socket bytesRead (HTTP headers and WebSocket framing included);
// browser viewer = daemon socket bytesWritten (same framing, measured on the producer side).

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
const EVERY = Number(args.every ?? 1);
const MAX_FPS = Number(args.maxfps ?? 0);
const VIEWER = args.viewer ?? 'node';
const SETTLE_MS = 350; // the current viewer waits this long after each request settles
const VIEW = { width: 800, height: 600 };
const TOLERANCE = 28;
const COLORS = { a: [33, 66, 99], b: [200, 60, 40] };
const CLK_TCK = 100;
const HEADER_BYTES = 12; // stream frame header: u32 sequence, f64 capture time (epoch ms)
const epoch = () => performance.timeOrigin + performance.now();

const QUERY = {
    idle: '',
    scroll: 'scroll=1',
    motion: 'motion=1',
    click: 'click=1',
    'click-motion': 'click=1&motion=1',
    slow: 'click=1&motion=1',
}[SCENARIO];
if (QUERY === undefined) throw new Error(`unknown scenario ${SCENARIO}`);
if (!['node', 'browser'].includes(VIEWER)) throw new Error(`unknown viewer ${VIEWER}`);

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

// The viewer page: decodes with the browser's own JPEG decoder and reports when each frame is painted.
const VIEWER_HTML = `<!doctype html><meta charset=utf-8><title>CLO-1018 viewer</title>
<style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id=c width=${VIEW.width} height=${VIEW.height}></canvas>
<script>
const q = new URLSearchParams(location.search);
const path = q.get('path'); const slow = Number(q.get('slow') || 0);
const ctx = document.getElementById('c').getContext('2d', { willReadFrequently: true });
const epoch = () => performance.timeOrigin + performance.now();
const sample = () => {
  const d = ctx.getImageData(40, 40, 20, 20).data; let r = 0, g = 0, b = 0; const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  return [r / n, g / n, b / n].map(Math.round);
};
const paint = async bytes => {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  ctx.drawImage(bitmap, 0, 0); bitmap.close();
};
if (path === 'poll') {
  const report = (capturedAt, shownAt, rgb) => fetch('/report', { method: 'POST', body: JSON.stringify({ capturedAt, shownAt, rgb }) });
  (async () => {
    for (;;) {
      const reply = await (await fetch('/frame', { method: 'POST' })).json();
      const raw = atob(reply.frame.jpeg); const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      await paint(bytes);
      const capturedAt = reply.capturedAt;
      requestAnimationFrame(() => { report(capturedAt, epoch(), sample()); });
      if (slow) await new Promise(resolve => setTimeout(resolve, slow));
      await new Promise(resolve => setTimeout(resolve, ${SETTLE_MS}));
    }
  })();
} else {
  const ws = new WebSocket('ws://' + location.host + '/stream'); ws.binaryType = 'arraybuffer';
  ws.onmessage = async event => {
    if (typeof event.data === 'string') return;
    const view = new DataView(event.data);
    const capturedAt = view.getFloat64(4);
    await paint(new Uint8Array(event.data, 12));
    requestAnimationFrame(() => {
      ws.send(JSON.stringify({ t: 'shown', capturedAt, shownAt: epoch(), rgb: sample() }));
      setTimeout(() => ws.send(JSON.stringify({ t: 'ack' })), slow);
    });
  };
}
</script>`;

// ---- one daemon-side server: page, viewer, poll frames, input, reports and the stream socket ----
const server = createServer();
const wss = new WebSocketServer({ noServer: true });
const shown = [];
let pollCapturedAt = 0;
let viewerConnected = null;
let viewerReady;
const viewerReadyPromise = new Promise(resolve => (viewerReady = resolve));
const sendHtml = (response, html) =>
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
server.on('request', async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/page') return sendHtml(response, PAGE_HTML);
    if (request.method === 'GET' && url.pathname === '/viewer') return sendHtml(response, VIEWER_HTML);
    if (request.method !== 'POST') return response.writeHead(404).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (url.pathname === '/report') {
        shown.push({ capturedAt: body.capturedAt, shownAt: body.shownAt, rgb: body.rgb, at: epoch() });
        return response.writeHead(204).end();
    }
    if (url.pathname === '/input') {
        if (body.action === 'click') await dispatchClick();
        else await dispatchWheel(body.deltaY);
        return response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    }
    if (url.pathname === '/frame') return answerFrame(response);
    response.writeHead(404).end();
});
server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://127.0.0.1').pathname !== '/stream') return socket.destroy();
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
});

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

// ---- launch headless Chromium with the hosted launcher's flags ---------------------
const CHROMIUM_FLAGS = [
    '--headless',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--window-size=${VIEW.width},${VIEW.height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // Same viewport for both paths: without this, the page scrollbar trims the visible rect.
    '--hide-scrollbars',
];
async function launchChromium() {
    const profile = await mkdtemp('/tmp/clo1013-profile-');
    const proc = spawn(
        '/usr/lib/chromium/chromium-headless-shell',
        [...CHROMIUM_FLAGS, `--user-data-dir=${profile}`, 'about:blank'],
        { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    const exited = once(proc, 'exit');
    const endpoint = await Promise.race([
        new Promise(resolve => {
            let log = '';
            proc.stderr.setEncoding('utf8').on('data', chunk => {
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
    const target = targetInfos.find(info => info.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    return { proc, cdp, profile, exited, target, sessionId };
}
async function navigate(chromium, url) {
    const loaded = chromium.cdp.once(chromium.sessionId, 'Page.loadEventFired');
    await chromium.cdp.send('Page.navigate', { url }, chromium.sessionId);
    await loaded;
}

// ---- start the daemon side -----------------------------------------------------------
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const ORIGIN = `http://localhost:${server.address().port}`;
const PAGE = `${ORIGIN}/page?${QUERY}`;

const content = await launchChromium();
const { cdp, sessionId, target: targetInfo } = content;
const browser = content.proc;
await navigate(content, PAGE);
await sleep(500);

// The browser viewer starts only after the daemon side is listening for it (see runPoll and runStream).
let viewerChromium;
let viewerStart;
async function startBrowserViewer() {
    viewerChromium = await launchChromium();
    await navigate(viewerChromium, `${ORIGIN}/viewer?path=${PATH_KIND}&slow=${SLOW_MS}`);
    await sleep(300);
    viewerStart = await treeJiffies(viewerChromium.proc.pid);
}

// ---- daemon-side input (not gated by frames) ---------------------------------------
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

// ---- measurements -----------------------------------------------------------------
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
const rgbMatches = (rgb, want) => rgb.every((value, i) => Math.abs(value - want[i]) <= TOLERANCE);
function summarize(values) {
    const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!finite.length) return null;
    const at = p => Number(finite[Math.min(finite.length - 1, Math.floor((p / 100) * finite.length))].toFixed(1));
    return { n: finite.length, p50: at(50), p90: at(90), max: at(100) };
}
const stats = {
    captured: 0, // frames the daemon obtained from Chromium
    delivered: 0, // frames the viewer received
    dropped: 0, // stream: captured frames replaced before they were sent
    maxPending: 0, // stream: pending slot occupancy (bounded at one)
    wireBytes: 0, // viewer socket bytes read (node viewer) or written by the daemon (browser viewer)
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

// ---- poll frames: the daemon's answer (current hosted.ts shape) ----------------------------
let pollSocketBytes = 0;
async function answerFrame(response) {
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
            clip: { x: visible.pageX, y: visible.pageY, width: visible.clientWidth, height: visible.clientHeight, scale: 1 },
        },
        sessionId
    );
    pollCapturedAt = epoch();
    stats.captured++;
    stats.captureMs.push(performance.now() - started);
    const reply = JSON.stringify({
        capturedAt: pollCapturedAt,
        frame: { jpeg: data, url: PAGE, controls: { canGoBack: false, canGoForward: false, viewport: null } },
    });
    if (VIEWER === 'browser') {
        // The browser viewer's counters: the node viewer counts these on its side of the socket.
        stats.payloadBytes += Buffer.byteLength(reply);
        stats.jpegBytes += Buffer.byteLength(data, 'base64');
    }
    const socket = response.socket;
    const before = socket.bytesWritten;
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(reply) });
    response.end(reply, () => {
        pollSocketBytes += socket.bytesWritten - before;
    });
}

// ---- path: poll -----------------------------------------------------------------------
async function runPoll() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    let socket;
    const post = (route, body) =>
        new Promise((resolve, reject) => {
            const req = httpRequest(
                { host: '127.0.0.1', port: server.address().port, path: route, method: 'POST', agent, headers: { 'content-type': 'application/json' } },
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

    // Node viewer: one request at a time, 350 ms after each settles.
    async function pollOnce() {
        // The keep-alive socket appears with the first request, so its counter starts at zero.
        const before = socket ? socket.bytesRead : 0;
        const body = await post('/frame', '{}');
        const received = epoch();
        stats.wireBytes += socket.bytesRead - before;
        const { frame, capturedAt } = JSON.parse(body);
        stats.delivered++;
        stats.payloadBytes += body.length;
        const bytes = Buffer.from(frame.jpeg, 'base64');
        stats.jpegBytes += bytes.length;
        stats.ages.push(received - capturedAt);
        return { bytes, received };
    }

    if (VIEWER === 'browser') {
        // The browser viewer polls on its own; the daemon only answers.
        await startBrowserViewer();
        if (['click', 'click-motion'].includes(SCENARIO)) await browserClicks();
        else {
            const wheel =
                SCENARIO === 'scroll' ? setInterval(() => void dispatchWheel(100), 100) : undefined;
            await sleep(DURATION);
            clearInterval(wheel);
        }
        agent.destroy();
        return;
    }
    const deadline = performance.now() + DURATION;
    if (['idle', 'scroll', 'motion'].includes(SCENARIO)) {
        const wheel =
            SCENARIO === 'scroll'
                ? setInterval(() => void post('/input', JSON.stringify({ action: 'wheel', deltaY: 100 })).catch(() => {}), 100)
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
            const t0 = epoch();
            await post('/input', JSON.stringify({ action: 'click' }));
            stats.inputRtt.push(epoch() - t0);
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
        const clicker = setInterval(async () => {
            const t0 = epoch();
            await post('/input', JSON.stringify({ action: 'click' })).catch(() => {});
            stats.inputRtt.push(epoch() - t0);
        }, 1000);
        while (performance.now() < deadline) {
            await pollOnce();
            await sleep(SLOW_MS);
            await sleep(SETTLE_MS);
        }
        clearInterval(clicker);
    }
    agent.destroy();
}

// ---- path: stream ---------------------------------------------------------------------------
async function runStream() {
    let viewerSocket;
    let viewerBusy = false; // true from a send until the viewer's application-level ack
    let pending; // the newest captured frame not yet sent: bounded to one
    let sequence = 0;
    let lastSentAt = -Infinity;
    let streamBytesWritten = 0;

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
        viewerReady();
        socket.on('message', async (data, isBinary) => {
            if (isBinary) return;
            const message = JSON.parse(data.toString());
            if (message.t === 'ack') {
                viewerBusy = false; // a viewer frame ack, not a Chromium ack
                flush();
                return;
            }
            if (message.t === 'shown') {
                stats.delivered++;
                stats.ages.push(message.shownAt - message.capturedAt);
                shown.push({ capturedAt: message.capturedAt, shownAt: message.shownAt, rgb: message.rgb, at: epoch() });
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
        pending = { seq: ++sequence, bytes: Buffer.from(params.data, 'base64'), capturedAt: epoch() };
        stats.maxPending = Math.max(stats.maxPending, 1);
        flush();
    });
    await cdp.send(
        'Page.startScreencast',
        { format: 'jpeg', quality: 65, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: EVERY },
        sessionId
    );

    let viewer;
    let readWire = () => 0;
    let wireStart = 0;
    const inputReplies = new Map();
    let inputId = 0;
    let waiting; // { rgb, resolve } while a click's frame is awaited (node viewer)
    if (VIEWER === 'node') {
        viewer = new WebSocket(`ws://127.0.0.1:${server.address().port}/stream`);
        await once(viewer, 'open');
        viewer.on('message', (data, isBinary) => {
            if (!isBinary) {
                const message = JSON.parse(data.toString());
                inputReplies.get(message.id)?.();
                return;
            }
            const received = epoch();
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
        readWire = () => viewer._socket.bytesRead;
        wireStart = readWire();
    } else {
        await startBrowserViewer();
        await viewerReadyPromise;
        const socketNow = () => wss.clients.values().next().value?._socket?.bytesWritten ?? 0;
        wireStart = socketNow();
        readWire = socketNow;
    }
    const sendInput = message =>
        new Promise(resolve => {
            const id = ++inputId;
            inputReplies.set(id, () => {
                inputReplies.delete(id);
                resolve();
            });
            viewer.send(JSON.stringify({ ...message, id }));
        });

    const deadline = performance.now() + DURATION;
    if (VIEWER === 'browser') {
        // The browser viewer was started with the handler above; clicks come from the daemon side.
        if (['click', 'click-motion'].includes(SCENARIO)) await browserClicks();
        else {
            const wheel = SCENARIO === 'scroll' ? setInterval(() => void dispatchWheel(100), 100) : undefined;
            await sleep(DURATION);
            clearInterval(wheel);
        }
    } else if (['idle', 'scroll', 'motion'].includes(SCENARIO)) {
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
    viewer?.close();
}

// Browser viewer clicks: the click is dispatched on the daemon side at t0; visible when the viewer
// paints a frame at or after t0 whose indicator has the expected colour.
async function browserClicks() {
    for (let index = 0; index < CLICKS; index++) {
        // --jitter spreads clicks over 400-800 ms, so they do not land on the same phase of a 350 ms poll.
        await sleep(400 + (args.jitter ? Math.random() * 400 : 0));
        const expected = index % 2 === 0 ? COLORS.b : COLORS.a;
        const t0 = epoch();
        await dispatchClick();
        stats.inputRtt.push(epoch() - t0);
        let found = Infinity;
        for (let wait = 0; wait < 300 && found === Infinity; wait++) {
            const hit = shown.find(frame => frame.shownAt >= t0 && rgbMatches(frame.rgb, expected));
            if (hit) found = hit.shownAt - t0;
            else await sleep(10);
        }
        stats.clickToFrame.push(found);
    }
}

if (PATH_KIND === 'poll') await runPoll();
else await runStream();

// Browser viewer, poll path: the viewer's reports carry the capture time from each reply, so ages
// come from them, and wire bytes are the daemon socket bytes written for the answers.
if (VIEWER === 'browser' && PATH_KIND === 'poll') {
    for (const frame of shown) {
        stats.delivered++;
        stats.ages.push(frame.shownAt - frame.capturedAt);
    }
    stats.wireBytes = pollSocketBytes;
}

const elapsedMs = performance.now() - startedAt;
const endCpu = process.cpuUsage(startCpu);
const endTree = await treeJiffies(browser.pid);
const chromiumCpuMs = ((endTree.total - startTree.total) * 1000) / CLK_TCK;
const viewerCpuMs = viewerChromium
    ? ((await treeJiffies(viewerChromium.proc.pid)).total - viewerStart.total) * 1000 / CLK_TCK
    : null;
const seconds = elapsedMs / 1000;
const harnessCpuMs = (endCpu.user + endCpu.system) / 1000;

const out = {
    path: PATH_KIND,
    scenario: SCENARIO,
    viewer: VIEWER,
    every: EVERY,
    maxFps: MAX_FPS || null,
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
        harness: Number(((harnessCpuMs / elapsedMs) * 100).toFixed(1)),
        producerChromium: Number(((chromiumCpuMs / elapsedMs) * 100).toFixed(1)),
        viewerChromium: viewerCpuMs === null ? null : Number(((viewerCpuMs / elapsedMs) * 100).toFixed(1)),
    },
    chromiumProcesses: endTree.processes,
    ageMs: summarize(stats.ages),
    captureMs: summarize(stats.captureMs),
    decodeMs: summarize(stats.decodeMs),
    inputRttMs: summarize(stats.inputRtt),
    clickToVisibleMs: summarize(stats.clickToFrame),
    clickMisses: stats.clickToFrame.filter(value => !Number.isFinite(value)).length,
};
const line = JSON.stringify(out);
console.log(line);
if (args.out) await writeFile(args.out, `${line}\n`, { flag: 'a' });

await cdp.close();
content.proc.kill();
await content.exited;
if (viewerChromium) {
    await viewerChromium.cdp.close();
    viewerChromium.proc.kill();
    await viewerChromium.exited;
}
server.close();
wss.close();
await rm(content.profile, { recursive: true, force: true });
if (viewerChromium) await rm(viewerChromium.profile, { recursive: true, force: true });
process.exit(0);
