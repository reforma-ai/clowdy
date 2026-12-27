import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';

assert(!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, 'fixture must have no display');
assert.equal(process.platform, 'linux');
const sandboxDisabled = process.argv.includes('--sandbox-disabled');
const deadline = setTimeout(() => {
    console.error('Probe timed out');
    process.exit(1);
}, 30_000);

function pngFrame(encoded) {
    const png = Buffer.from(encoded, 'base64');
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(png[24], 8);
    assert([2, 6].includes(png[25]), 'expected RGB or RGBA color');
    assert.equal(png[28], 0);
    const pixels = [];
    for (let offset = 8; offset < png.length;) {
        const size = png.readUInt32BE(offset);
        if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT')
            pixels.push(png.subarray(offset + 8, offset + 8 + size));
        offset += 12 + size;
    }
    // Each PNG row filter predicts zero for every channel of the top-left pixel.
    const rgb = [...inflateSync(Buffer.concat(pixels)).subarray(1, 4)];
    return { rgb, width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length };
}

async function connect(endpoint) {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    let seq = 0;
    const pending = new Map();
    const listeners = new Set();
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
        for (const listener of listeners) {
            if (message.method !== listener.method || message.sessionId !== listener.sessionId) continue;
            listeners.delete(listener);
            listener.resolve(message.params);
        }
    });
    return {
        send(method, params = {}, sessionId) {
            const id = ++seq;
            return new Promise((resolve, reject) => {
                pending.set(id, { method, resolve, reject });
                socket.send(JSON.stringify({ id, method, params, sessionId }));
            });
        },
        next(method, sessionId) {
            return new Promise(resolve => listeners.add({ method, sessionId, resolve }));
        },
        async close() {
            const closed = once(socket, 'close');
            socket.close();
            await closed;
        },
    };
}

async function readFrame(client, session, expected) {
    let nextFrame = client.next('Page.screencastFrame', session);
    await client.send('Page.startScreencast', { format: 'png', maxWidth: 800, maxHeight: 600 }, session);
    for (let index = 0; index < 8; index++) {
        const { data, sessionId: frameId } = await nextFrame;
        const { rgb, width, height, bytes } = pngFrame(data);
        assert(Number.isInteger(frameId));
        const matches = rgb.every((channel, index) => channel === expected[index]);
        if (!matches) nextFrame = client.next('Page.screencastFrame', session);
        await client.send('Page.screencastFrameAck', { sessionId: frameId }, session);
        assert(width > 300 && height > 300);
        if (matches) {
            await client.send('Page.stopScreencast', {}, session);
            return { width, height, bytes, rgb, ack: frameId, precedingFrames: index };
        }
        console.log('Acknowledged preceding frame:', { rgb, frameId });
    }
    throw new Error('Expected rendered state did not arrive');
}

async function rendererStatus(client) {
    const { processInfo } = await client.send('SystemInfo.getProcessInfo');
    return Promise.all(processInfo.filter(x => x.type === 'renderer').map(async ({ id }) => {
        const status = await readFile(`/proc/${id}/status`, 'utf8');
        const fields = status.split('\n').filter(line => /^(?:NoNewPrivs|Seccomp|Seccomp_filters|CapEff):/.test(line));
        return { id, fields };
    }));
}

let requests = 0;
const site = createServer((request, response) => {
    if (request.url !== '/host-marker') {
        response.writeHead(404).end();
        return;
    }
    requests++;
    assert.equal(request.socket.remoteAddress, '127.0.0.1');
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
        <title>Headless Linux fixture</title>
        <style>
          html,body { margin: 0; width: 100%; height: 100%; background: rgb(33,66,99) }
          html[data-clicked],html[data-clicked] body { background: rgb(123,81,45) }
          button { position: absolute; top: 40px; left: 40px; width: 100px; height: 40px }
        </style>
        <button>Click once</button>
        <script>
          window.probeState = { clicks: 0, trusted: false };
          document.querySelector('button').addEventListener('click', event => {
            window.probeState = { clicks: window.probeState.clicks + 1, trusted: event.isTrusted };
            document.documentElement.dataset.clicked = 'yes';
            document.querySelector('button').textContent = 'Clicked';
          });
        </script>`);
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const page = `http://localhost:${site.address().port}/host-marker`;
const profile = await mkdtemp(join('/tmp', 'clowdy-980-profile-'));
const browser = spawn('/usr/lib/chromium/chromium-headless-shell', [
    '--headless', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=800,600', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking',
    ...(sandboxDisabled ? ['--no-sandbox'] : []),
    ...(process.argv.includes('--user-namespace-sandbox') ? ['--disable-setuid-sandbox'] : []),
    'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const exited = once(browser, 'exit');
try {
    const endpoint = await Promise.race([
        new Promise(resolve => {
            let log = '';
            browser.stderr.setEncoding('utf8').on('data', chunk => {
                process.stderr.write(chunk);
                log += chunk;
                const match = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
                if (match) resolve(match[1]);
            });
        }),
        exited.then(([code, signal]) => { throw new Error(`Browser exited during start (${code ?? signal})`); }),
    ]);

    const first = await connect(endpoint);
    const version = await first.send('Browser.getVersion');
    console.log('Runtime:', JSON.stringify({ product: version.product, protocol: version.protocolVersion, revision: version.revision, node: process.version, arch: process.arch, uid: process.getuid(), sandboxDisabled }));
    const firstTargets = await first.send('Target.getTargets');
    const initial = firstTargets.targetInfos.find(target => target.type === 'page');
    assert(initial);
    const firstSession = (await first.send('Target.attachToTarget', { targetId: initial.targetId, flatten: true })).sessionId;
    await first.send('Page.enable', {}, firstSession);
    const loaded = first.next('Page.loadEventFired', firstSession);
    const navigation = await first.send('Page.navigate', { url: page }, firstSession);
    assert.equal(navigation.errorText, undefined);
    await loaded;
    console.log('PASS Linux loopback page from Chromium without DISPLAY or WAYLAND_DISPLAY');
    const before = await readFrame(first, firstSession, [33, 66, 99]);
    console.log('PASS first PNG frame acknowledged:', before);
    await first.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: 90, y: 60, button: 'left', buttons: 1, clickCount: 1,
    }, firstSession);
    await first.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: 90, y: 60, button: 'left', buttons: 0, clickCount: 1,
    }, firstSession);
    const click = await first.send('Runtime.evaluate', { expression: 'window.probeState', returnByValue: true }, firstSession);
    assert.deepEqual(click.result.value, { clicks: 1, trusted: true });
    await first.close();
    console.log('PASS trusted coordinate click completed before viewer disconnected');

    const second = await connect(endpoint);
    const secondTargets = await second.send('Target.getTargets');
    const existing = secondTargets.targetInfos.find(target => target.targetId === initial.targetId);
    assert.equal(existing?.url, page);
    const secondSession = (await second.send('Target.attachToTarget', { targetId: existing.targetId, flatten: true })).sessionId;
    assert.notEqual(secondSession, firstSession);
    const observed = await second.send('Runtime.evaluate', { expression: 'window.probeState', returnByValue: true }, secondSession);
    assert.deepEqual(observed.result.value, { clicks: 1, trusted: true });
    const after = await readFrame(second, secondSession, [123, 81, 45]);
    assert.equal(requests, 1);
    console.log('PASS fresh CDP connection reattached to the same tab and acknowledged its updated frame without navigation:', after);
    console.log('Renderer sandbox status:', JSON.stringify(await rendererStatus(second)));
    console.log('Test process sandbox status:', (await readFile('/proc/self/status', 'utf8')).split('\n').filter(line => /^(?:NoNewPrivs|Seccomp|Seccomp_filters|CapEff):/.test(line)).join(', '));
    await second.close();
} finally {
    browser.kill();
    await exited;
    site.close();
    await rm(profile, { recursive: true, force: true });
    clearTimeout(deadline);
}
