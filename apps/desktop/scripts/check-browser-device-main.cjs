const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const dgram = require('node:dgram');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { app, BrowserWindow, webContents } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
if (!root) throw new Error('Device browser check needs its isolated directory');
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(done, message, timeout = 10_000) {
    const deadline = Date.now() + timeout;
    while (!(await done())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
        await pause(25);
    }
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** A site on a device: a page, a worker, a service worker and a WebSocket. */
function site(name) {
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(req.url);
        const script = req.url.endsWith('.js');
        res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
        if (req.url === '/worker.js') res.end("fetch('/from-worker').then(r => r.text()).then(postMessage)");
        else if (req.url === '/sw.js')
            res.end(
                "addEventListener('message', e => e.waitUntil(fetch('/from-sw').then(() => e.source.postMessage('ok'))))"
            );
        else if (req.url.startsWith('/from-') || req.url === '/tick') res.end(name);
        else if (req.url === '/file') {
            res.setHeader('content-disposition', 'attachment; filename=x.txt');
            res.end('x');
        } else
            res.end(
                `<title>${name}</title><link rel="icon" href="/icon.png"><input id="field"><button>Comment target</button>`
            );
    });
    server.on('upgrade', (req, socket) => {
        seen.push('ws');
        const accept = createHash('sha1')
            .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');
        socket.on('error', () => undefined);
        socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        socket.write(Buffer.concat([Buffer.from([0x81, name.length]), Buffer.from(name)]));
    });
    return { server, seen };
}

async function check() {
    const { BrowserViews, DeviceBrowsers, openDeviceBrowserProfile, openBrowserProxy } = require(
        path.join(root, 'device.cjs')
    );
    // What must stay silent: this computer's own server on the address the pages use, and a UDP port for WebRTC.
    const trapped = [];
    const trap = http.createServer((req, res) => {
        trapped.push(req.url);
        res.end('local');
    });
    trap.on('upgrade', (req, socket) => {
        trapped.push('ws');
        socket.destroy();
    });
    const port = await listen(trap);
    const udp = dgram.createSocket('udp4');
    let packets = 0;
    udp.on('message', () => packets++);
    await new Promise(resolve => udp.bind(0, '127.0.0.1', resolve));

    const devices = {};
    for (const name of ['a', 'b']) {
        const { server, seen } = site(name);
        devices[name] = { seen, port: await listen(server), hosts: [], routes: [], state: 'available' };
    }
    const published = [];
    const annotations = [];
    const browsers = new DeviceBrowsers({
        routes: {
            state: id => devices[id].state,
            deviceKey: id => id,
            open: async (id, lifetime) => {
                const device = devices[id];
                const carrier = new AbortController();
                const signal = AbortSignal.any([lifetime, carrier.signal]);
                const proxy = await openBrowserProxy(
                    host =>
                        new Promise((resolve, reject) => {
                            device.hosts.push(host);
                            const socket = net.connect(device.port, '127.0.0.1', () => resolve(socket));
                            socket.once('error', reject);
                        })
                );
                signal.addEventListener('abort', proxy.disable, { once: true });
                const route = { carrier, port: proxy.port, closed: false };
                device.routes.push(route);
                return {
                    deviceKey: id,
                    proxy: {
                        port: proxy.port,
                        signal,
                        authenticate: proxy.authenticate,
                        close: async () => {
                            await proxy.close();
                            route.closed = true;
                        },
                    },
                };
            },
        },
        openProfile: openDeviceBrowserProfile,
        createViews: (window, session, daemonId, notify, notifyAnnotation) =>
            new BrowserViews(window, session, notify, { routed: { daemonId }, notifyAnnotation }),
        publish: (_window, target, state) => published.push({ target, state }),
        publishAnnotation: (_window, target, event) => annotations.push({ target, event }),
        routeChanged: () => undefined,
    });
    const window = new BrowserWindow({
        show: false,
        x: -3000,
        width: 900,
        height: 700,
        focusable: false,
        webPreferences: { sandbox: true, backgroundThrottling: false },
    });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    const own = new Set(webContents.getAllWebContents().map(contents => contents.id));
    const pages = () => webContents.getAllWebContents().filter(contents => !own.has(contents.id));
    const url = `http://localhost:${port}/`;
    await window.loadURL('data:text/html,control');
    const a = { daemonId: 'a', space: 's' };
    const b = { daemonId: 'b', space: 's' };
    const step = message => console.log(`ok - ${message}`);

    assert.equal(await browsers.open(window, a), 'native');
    await browsers.command(window, a, { type: 'new', url });
    await waitFor(() => pages()[0]?.getTitle() === 'a', 'page of device A');
    const page = pages()[0];
    assert.equal(page.getWebRTCIPHandlingPolicy(), 'disable_non_proxied_udp');
    step('localhost opens on the device, with the WebRTC policy set');

    const run = (contents, code) => contents.executeJavaScript(code, true);
    window.showInactive();
    await waitFor(() => window.webContents.mainFrame.visibilityState === 'visible', 'annotation window paints');
    const { selectedId: tabId } = await browsers.command(window, a, {
        type: 'bounds',
        bounds: { x: 0, y: 0, width: 600, height: 400 },
    });
    const comment = { tabId, owner: 'draft-a', sessionId: 'session-a', type: 'start' };
    assert.deepEqual(await browsers.annotation(window, a, comment), { active: true });
    const { x, y } = await run(
        page,
        `(() => {
        const rect = document.querySelector('button').getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`
    );
    // Drive the native view's input handler without focusing the user's Desktop.
    const input = { x, y, button: 'left', clickCount: 1 };
    page.emit('before-mouse-event', { preventDefault() {} }, { ...input, type: 'mouseDown' });
    page.emit('before-mouse-event', { preventDefault() {} }, { ...input, type: 'mouseUp' });
    await waitFor(() => annotations.some(({ event }) => event.result.selection), 'device annotation is captured');
    const { target: captureTarget, event: capture } = annotations.find(({ event }) => event.result.selection);
    assert.deepEqual(
        [captureTarget, capture.tabId, capture.owner, capture.sessionId],
        [a, tabId, 'draft-a', 'session-a']
    );
    assert.equal(capture.result.selection.target.kind, 'element');
    assert.equal(capture.result.selection.page.url, url);
    assert.match(capture.result.selection.image, /^data:image\/png;base64,iVBORw0KGgo/);
    await browsers.annotation(window, a, { ...comment, type: 'stop' });
    window.hide();
    step('a real page on the proxy captures a marked screenshot for the correct device tab and draft');
    assert.equal(await run(page, "fetch('/from-page').then(r => r.text())"), 'a');
    assert.equal(
        await run(page, 'new Promise(r => { new WebSocket(`ws://${location.host}/`).onmessage = e => r(e.data) })'),
        'a'
    );
    assert.equal(await run(page, "new Promise(r => { new Worker('/worker.js').onmessage = e => r(e.data) })"), 'a');
    assert.equal(
        await run(
            page,
            `new Promise(async r => {
                navigator.serviceWorker.onmessage = e => r(e.data);
                await navigator.serviceWorker.register('/sw.js');
                (await navigator.serviceWorker.ready).active.postMessage('go');
            })`
        ),
        'ok'
    );
    assert.equal(await run(page, `fetch('http://127.0.0.1:${port}/tick', { mode: 'no-cors' }).then(() => 'ok')`), 'ok');
    assert.equal(
        await run(page, "fetch('http://only-on-the-device.test/tick', { mode: 'no-cors' }).then(() => 'ok')"),
        'ok'
    );
    assert(devices.a.hosts.includes('only-on-the-device.test'), 'the device resolves names');
    for (const request of ['/from-page', 'ws', '/from-worker', '/from-sw'])
        assert(devices.a.seen.includes(request), request);
    step('fetch, WebSocket, worker and service worker requests, and HTTP host names, go through the device');

    const gather = `new Promise(async r => {
        const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp.address().port}' }] });
        peer.createDataChannel('x');
        await peer.setLocalDescription(await peer.createOffer());
        setTimeout(() => { peer.close(); r(); }, 1500);
    })`;
    await run(window.webContents, gather);
    assert(packets > 0, 'an ordinary page reaches the UDP port, so silence means something');
    await pause(300);
    packets = 0;
    await run(page, gather);
    assert.equal(packets, 0);
    step('a STUN request over UDP does not bypass the proxy (WebRTC over TCP and its DNS are not checked)');

    assert.equal(await run(page, 'Notification.requestPermission()'), 'denied');
    assert.equal(
        await run(page, "navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'yes', e => e.name)"),
        'NotAllowedError'
    );
    assert.equal(await run(page, `window.open('${url}opened') === null`), true);
    await waitFor(() => pages().length === 2 && pages().every(contents => contents.getTitle() === 'a'), 'opened tab');
    const opened = pages().find(contents => contents !== page);
    assert.equal(opened.session, page.session);
    assert.equal(opened.getWebRTCIPHandlingPolicy(), 'disable_non_proxied_udp');
    assert.equal(await run(opened, 'window.opener === null'), true);
    await run(page, "void window.open('file:///etc/hosts')");
    await pause(200);
    assert.equal(pages().length, 2);
    step('permissions are refused, and a new window is a routed tab without an opener');

    await run(page, "document.querySelector('#field').value = 'typed'; 1");
    browsers.hide(window);
    assert.equal(await browsers.open(window, b), 'native');
    await browsers.command(window, b, { type: 'new', url });
    await waitFor(() => pages().some(contents => contents.getTitle() === 'b'), 'page of device B');
    const other = pages().find(contents => contents.getTitle() === 'b');
    assert.notEqual(other.session, page.session);
    await assert.rejects(browsers.command(window, a, { type: 'reload' }));
    assert.deepEqual(await browsers.annotation(window, a, comment), { active: false });
    assert.equal(await browsers.open(window, a), 'native');
    assert.equal(await run(page, "document.querySelector('#field').value"), 'typed');
    assert.equal(devices.a.routes.length, 1);
    step('another device has its own profile, and coming back keeps the form and the route');

    await run(page, "setInterval(() => fetch('/tick').catch(() => 0), 20); 1");
    await waitFor(() => devices.a.seen.includes('/tick'), 'background traffic');
    const lost = page.session;
    devices.a.routes[0].carrier.abort();
    await pause(100);
    const heard = devices.a.seen.length;
    await waitFor(() => devices.a.routes[0].closed, 'the port is given back', 15_000);
    assert.equal(pages().filter(contents => contents.session === lost).length, 0);
    assert.deepEqual(lost.serviceWorkers.getAllRunning(), {});
    await pause(300);
    assert.equal(devices.a.seen.length, heard);
    assert.equal(devices.a.routes.length, 1);
    const { state } = published.findLast(({ target }) => target.daemonId === 'a');
    assert.equal(state.tabs.length, 2);
    assert(state.tabs.every(tab => tab.error));
    assert.equal(await run(other, "fetch('/from-page').then(r => r.text())"), 'b');
    step('a lost route closes its pages and workers, then its port, and leaves the other device alone');

    // Whatever takes the retired port over must hear nothing from the old profile.
    const late = [];
    const squatter = net.createServer(socket => late.push(socket.destroy()));
    await new Promise(resolve => squatter.listen(devices.a.routes[0].port, '127.0.0.1', resolve));
    await assert.rejects(lost.fetch(url));
    await pause(300);
    assert.equal(late.length, 0);
    squatter.close();
    step('the retired profile sends nothing to its old port');

    browsers.hide(window);
    assert.equal(await browsers.open(window, a), 'native');
    assert.equal(devices.a.routes.length, 1);
    assert((await browsers.command(window, a, { type: 'state' })).tabs.every(tab => tab.error));
    step('showing the panel leaves failed tabs on their error until an explicit reload');

    await browsers.command(window, a, { type: 'reload' });
    await waitFor(() => pages().some(contents => contents.getTitle() === 'a'), 'page after a reload');
    const again = pages().find(contents => contents.getTitle() === 'a');
    assert.notEqual(again.session, lost);
    assert.equal(devices.a.routes.length, 2);
    step('a reload opens a new route in a new profile');

    browsers.windowClosed(window);
    await waitFor(
        () => devices.a.routes[1].closed && devices.b.routes[0].closed,
        'the routes end with the window',
        15_000
    );
    assert.equal(pages().length, 0);
    assert.deepEqual(trapped, []);
    assert.equal(packets, 0);
    step('closing the window ends every route, and the local HTTP and UDP listeners heard nothing from routed pages');
    window.destroy();
}

app.whenReady()
    .then(check)
    .then(
        () => app.exit(0),
        error => {
            console.error(error);
            app.exit(1);
        }
    );
