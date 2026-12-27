const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { app, BaseWindow, BrowserWindow, dialog, webContents } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
if (!root) throw new Error('Device agent check needs its isolated directory');
app.setPath('userData', path.join(root, 'profile'));
// macOS puts the window on the real desktop, and calls it occluded when the person covers it or moves to another desktop. Its page then counts as hidden, and the
// executor rightly refuses to attach or drag. This switch of Chromium's own tests keeps the tabs out of that, and `backgroundThrottling: false` keeps the window's page
// out. A window that is really hidden is still refused, which is checked below.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.on('window-all-closed', () => undefined);
dialog.showMessageBoxSync = () => {
    throw new Error('Fixture refused a native message box');
};

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(done, message, timeout = 10_000) {
    const deadline = Date.now() + timeout;
    while (!(await done())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
        await pause(25);
    }
}
/** A refusal that is awaited later. One that does not come fails there, and not as an unhandled rejection. */
function refusal(promise, message) {
    const refused = assert.rejects(promise, message);
    refused.catch(() => undefined);
    return refused;
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** A device's own server: a page that reports its clicks, and an answer that never comes. */
function site(name) {
    const seen = [];
    const held = new Set();
    const server = http.createServer((req, res) => {
        seen.push(req.url);
        if (req.url === '/slow') {
            held.add(res);
            return;
        }
        res.setHeader('content-type', 'text/html');
        res.end(
            `<title>${name}</title><body style="margin:0"><button style="position:absolute;left:0;top:0;width:200px;height:80px" onclick="fetch('/clicked')">Button of ${name}</button><input id="field" style="position:absolute;top:100px"></body>`
        );
    });
    return { server, seen };
}

async function check() {
    app.setActivationPolicy('accessory');
    const { BrowserViews, DeviceBrowsers, DeviceBrowserAgent, openDeviceBrowserProfile, openBrowserProxy } = require(
        path.join(root, 'device.cjs')
    );
    const step = message => console.log(`ok - ${message}`);
    // This computer's own server on the address the agents ask for. It must hear nothing.
    const trapped = [];
    const port = await listen(
        http.createServer((req, res) => {
            trapped.push(req.url);
            res.end('local');
        })
    );
    const url = `http://localhost:${port}/`;

    const devices = {};
    for (const name of ['a', 'b']) {
        const { server, seen } = site(name);
        devices[name] = { seen, port: await listen(server), routes: [] };
    }
    const browsers = new DeviceBrowsers({
        routes: {
            state: () => 'available',
            deviceKey: id => id,
            open: async (id, lifetime) => {
                const device = devices[id];
                const carrier = new AbortController();
                const signal = AbortSignal.any([lifetime, carrier.signal]);
                const proxy = await openBrowserProxy(
                    () =>
                        new Promise((resolve, reject) => {
                            const socket = net.connect(device.port, '127.0.0.1', () => resolve(socket));
                            socket.once('error', reject);
                        })
                );
                signal.addEventListener('abort', proxy.disable, { once: true });
                const route = { carrier, closed: false };
                device.routes.push(route);
                const close = async () => {
                    await proxy.close();
                    route.closed = true;
                };
                return {
                    deviceKey: id,
                    proxy: { port: proxy.port, signal, authenticate: proxy.authenticate, close },
                };
            },
        },
        openProfile: openDeviceBrowserProfile,
        createViews: (window, session, daemonId, notify) =>
            new BrowserViews(window, session, notify, { routed: { daemonId } }),
        publish: () => undefined,
        routeChanged: () => undefined,
    });
    const window = new BrowserWindow({
        show: false,
        x: -3000,
        y: 0,
        width: 700,
        height: 500,
        focusable: false,
        webPreferences: { sandbox: true, backgroundThrottling: false },
    });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,control');
    window.showInactive();
    await pause(100);

    const hideWindow = async () => {
        window.hide();
        await waitFor(() => !window.isVisible(), 'the window is hidden');
    };
    const showWindow = async () => {
        window.showInactive();
        await waitFor(() => window.isVisible(), 'the window is back');
    };

    const bounds = { x: 0, y: 0, width: 600, height: 400 };
    let panel;
    const show = async (daemonId, place = 'main') => {
        browsers.hide(window);
        const target = { daemonId, space: 'p' };
        assert.equal(await browsers.open(window, target), 'native');
        await browsers.command(window, target, { type: 'bounds', bounds });
        panel = { daemonId, projectId: 'p', place, chatId: `chat-${daemonId}` };
        return command => browsers.command(window, target, command);
    };
    const agent = new DeviceBrowserAgent({ browsers, usable: () => true, panel: () => panel });
    const connect = name => {
        const connection = new AbortController();
        const states = [];
        const controller = { signal: connection.signal, state: (id, state) => states.push(`${id} ${state}`) };
        const scope = { window, daemonId: name, projectId: 'p', place: 'main' };
        let count = 0;
        return {
            connection,
            states,
            end: leaseId => agent.end(controller, leaseId),
            ask: (leaseId, action) =>
                agent.execute(controller, scope, {
                    type: 'action',
                    actionId: `a${count++}`,
                    leaseId,
                    runId: `run-${name}`,
                    chatId: `chat-${name}`,
                    spaceId: 'p',
                    action,
                }),
        };
    };
    const own = new Set(webContents.getAllWebContents().map(contents => contents.id));
    const pages = name =>
        webContents.getAllWebContents().filter(item => !own.has(item.id) && (!name || item.getTitle() === name));
    const clicks = name => devices[name].seen.filter(item => item === '/clicked').length;
    const click = { type: 'click', target: { x: 50, y: 30 } };
    const open = { type: 'open', url, newTab: true };
    const attach = { type: 'open', url: 'https://example.com/', attachSelected: true };

    // The person's page on A, with something typed in it.
    const onA = await show('a');
    await onA({ type: 'new', url });
    await waitFor(() => pages('a').length === 1, 'the page of device A');
    const page = pages('a')[0];
    await page.executeJavaScript("document.querySelector('#field').value = 'typed'; 1");

    const a = connect('a');
    await hideWindow();
    await assert.rejects(a.ask('hidden', attach), /not visible/);
    assert.equal(page.debugger.isAttached(), false);
    await showWindow();
    const attached = await a.ask('attach', attach);
    assert.equal(attached.url, url);
    assert.equal(await page.executeJavaScript("document.querySelector('#field').value"), 'typed');
    const seen = await a.ask('attach', { type: 'observe', full: true });
    assert.match(seen.text, /Button of a/);
    await a.ask('attach', click);
    await waitFor(() => clicks('a') === 1, 'the click on device A');
    step('an agent attaches to the selected page, keeps its form, reads it and clicks in it');

    const b = connect('b');
    const opened = await b.ask('open', open);
    assert.equal(opened.title, 'b');
    assert.notEqual(pages('b')[0].session, page.session);
    await b.ask('open', click);
    await waitFor(() => clicks('b') === 1, 'the click on device B');
    assert.equal((await onA({ type: 'state' })).selectedId, attached.tabId);
    assert.equal(clicks('a'), 1);
    step('another device is worked on behind the panel, on its own localhost and profile');

    browsers.hide(window);
    await a.ask('attach', click);
    await show('b', 'feature');
    await a.ask('attach', click);
    await waitFor(() => clicks('a') === 3, 'the clicks behind the panel');
    const picture = await a.ask('attach', { type: 'screenshot' });
    assert(picture.image.data.length > 1000);
    assert.equal((await a.ask('attach', { type: 'context' })).top.origin, new URL(url).origin);
    await assert.rejects(b.ask('other-place', attach));
    step(
        'hiding the panel and showing another device leave the lease on its page; another worktree cannot be attached'
    );

    const again = await show('a');
    await again({ type: 'agentPause' });
    assert.equal((await again({ type: 'state' })).tabs[0].control.phase, 'paused');
    await assert.rejects(a.ask('attach', click));
    await page.executeJavaScript("document.querySelector('#field').value = 'by hand'; 1");
    await again({ type: 'agentResume' });
    await a.ask('attach', { type: 'observe', full: true });
    assert.equal(await page.executeJavaScript("document.querySelector('#field').value"), 'by hand');
    assert.deepEqual(a.states, ['attach paused', 'attach active']);
    assert.equal(clicks('a'), 3);
    step('the person takes the same page over and gives it back, with no action in between');

    const drag = { type: 'drag', from: { x: 300, y: 200 }, to: { x: 500, y: 300 }, steps: 50 };
    await hideWindow();
    await assert.rejects(a.ask('attach', drag), /not visible/);
    await showWindow();
    await again({ type: 'bounds', bounds });
    step('while the window is hidden, its page cannot be attached or dragged on');

    // The person's own command on the page stops an action that is on its way.
    const dragging = a.ask('attach', drag);
    const interrupted = refusal(dragging, /interacted/);
    await pause(400);
    await again({ type: 'zoom', step: 'in' });
    await interrupted;
    await again({ type: 'zoom', step: 'reset' });
    step('a command of the person interrupts an action in flight');

    const lost = page.session;
    const loading = a.ask('attach', { type: 'navigate', url: `${url}slow` });
    const refused = refusal(loading, /unavailable/);
    await waitFor(() => devices.a.seen.includes('/slow'), 'the request in flight');
    devices.a.routes[0].carrier.abort();
    await refused;
    assert.equal(a.states.at(-1), 'attach ended');
    const heard = devices.a.seen.length;
    await assert.rejects(a.ask('attach', click));
    await assert.rejects(a.ask('attach', open));
    await waitFor(() => devices.a.routes[0].closed, 'the port is given back', 15_000);
    assert.equal(pages().filter(item => item.session === lost).length, 0);
    assert.equal(devices.a.routes.length, 1);
    assert.equal(devices.a.seen.length, heard);
    step('a route lost during an action ends the lease, closes the page under its debugger, and nothing follows');

    const lostPanel = await show('a');
    assert((await lostPanel({ type: 'state' })).tabs.every(tab => tab.error));
    await assert.rejects(a.ask('late', attach));
    assert.equal(devices.a.routes.length, 1);
    const fresh = await a.ask('fresh', open);
    assert.equal(fresh.title, 'a');
    assert.equal(devices.a.routes.length, 2);
    assert.notEqual(pages('a')[0].session, lost);
    assert((await lostPanel({ type: 'state' })).tabs.some(tab => tab.error));
    await lostPanel({ type: 'select', id: fresh.tabId });
    a.end('fresh');
    assert.equal((await a.ask('fresh-attach', attach)).tabId, fresh.tabId);
    step('a new lease opens a new route and profile, and the lost tab keeps its error');

    b.connection.abort();
    await assert.rejects(b.ask('open', click));
    await waitFor(() => !pages('b')[0].debugger.isAttached(), 'the debugger of a closed connection');
    const second = connect('b');
    await assert.rejects(second.ask('open', click));
    assert.equal(clicks('b'), 1);
    step('a closed connection gives its page back, and a later one has none of its leases');

    const last = a.ask('fresh-attach', { type: 'navigate', url: `${url}slow` });
    const closed = refusal(last);
    await pause(200);
    browsers.windowClosed(window);
    await closed;
    await waitFor(() => devices.a.routes[1].closed && devices.b.routes[0].closed, 'the routes end', 15_000);
    assert.equal(pages().length, 0);
    assert.equal(BaseWindow.getAllWindows().length, 1);
    assert.deepEqual(trapped, []);
    step('closing the window ends the action and the routes, and the local server heard nothing');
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
