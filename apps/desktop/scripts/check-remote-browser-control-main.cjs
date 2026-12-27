const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { connect } = require('node:net');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { WebSocketServer } = require('ws');

const checkDir = process.env.CLOWDY_REMOTE_CONTROL_CHECK_DIR;
const {
    BrowserViews,
    DeviceBrowsers,
    DeviceBrowserAgent,
    RemoteBrowserControllers,
    openDeviceBrowserProfile,
    openBrowserProxy,
    CloudBrowserControlClient,
} = require(path.join(checkDir, 'bundle.cjs'));

const DAEMON_A = 'enrolled:conn_1:mch_a';
const SUBPROTOCOL = 'clowdy.browser-control.v1';

app.setPath('userData', path.join(checkDir, 'userData'));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (process.platform === 'darwin') {
    app.dock?.hide();
    app.setActivationPolicy?.('accessory');
}

async function waitFor(fn, label, timeoutMs = 15_000) {
    const start = Date.now();
    while (true) {
        const value = await fn();
        if (value) return value;
        if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}

async function run() {
    // 1. Local test site reached through openBrowserProxy (no external network).
    const site = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Routed Composition</title><h1>Remote tab live</h1>');
    });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    const sitePort = site.address().port;
    const siteUrl = `http://127.0.0.1:${sitePort}/`;

    // 2. Disposable loopback WebSocket relay speaking clowdy.browser-control.v1.
    const relaySockets = [];
    const relayMessages = [];
    const relayServer = createServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
    relayServer.on('upgrade', (req, socket, head) => {
        if (
            req.url !== '/v1/machines/mch_a/daemon/v1/browser/remote-control' ||
            req.headers.authorization !== 'Bearer tok_check' ||
            req.headers['x-clowdy-backend-protocol'] !== '1'
        ) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, socket, head, ws => {
            relaySockets.push(ws);
            ws.on('message', data => relayMessages.push(JSON.parse(data.toString())));
            wss.emit('connection', ws, req);
        });
    });
    await new Promise(resolve => relayServer.listen(0, '127.0.0.1', resolve));
    const relayUrl = `http://127.0.0.1:${relayServer.address().port}`;

    // 3. Two hidden transparent non-focusable BrowserWindows (never steal focus or touch user windows).
    const makeWindow = () => {
        const win = new BrowserWindow({
            width: 800,
            height: 600,
            show: false,
            focusable: false,
            transparent: true,
            frame: false,
            skipTaskbar: true,
        });
        win.setIgnoreMouseEvents(true);
        return win;
    };
    const win1 = makeWindow();
    const win2 = makeWindow();
    const windows = [win1, win2];

    const deviceBrowsers = new DeviceBrowsers({
        routes: {
            state: daemonId => (daemonId === DAEMON_A ? 'available' : 'unsupported'),
            deviceKey: daemonId => (daemonId === DAEMON_A ? 'key_a' : undefined),
            open: async (daemonId, lifetime) => {
                assert.equal(daemonId, DAEMON_A);
                const carrier = new AbortController();
                const signal = AbortSignal.any([lifetime, carrier.signal]);
                const proxy = await openBrowserProxy(async (host, port) => {
                    const sock = connect({ host, port });
                    await new Promise((resolve, reject) => {
                        sock.once('connect', resolve);
                        sock.once('error', reject);
                    });
                    return sock;
                });
                signal.addEventListener('abort', proxy.disable, { once: true });
                return {
                    deviceKey: 'key_a',
                    proxy: {
                        port: proxy.port,
                        signal,
                        authenticate: proxy.authenticate,
                        close: () => proxy.close(),
                    },
                };
            },
        },
        openProfile: openDeviceBrowserProfile,
        createViews: (window, partition, daemonId, notify) =>
            new BrowserViews(window, partition, notify, { routed: { daemonId } }),
        publish: () => undefined,
        routeChanged: () => undefined,
    });

    const connA = new AbortController();
    let controllers;
    const agent = new DeviceBrowserAgent({
        browsers: deviceBrowsers,
        usable: win => !win.isDestroyed(),
        panel: win => controllers.panelOf(win),
    });
    controllers = new RemoteBrowserControllers({
        backends: {
            remoteBrowserControlTargets: () =>
                connA.signal.aborted ? [] : [{ daemonId: DAEMON_A, deviceKey: 'key_a', connected: connA.signal }],
            openRemoteBrowserControl: async (_daemonId, handlers, signal) => {
                const client = await CloudBrowserControlClient.connect(
                    { url: relayUrl, token: 'tok_check', machineId: 'mch_a', handlers },
                    AbortSignal.any([signal, connA.signal])
                );
                return { client, deviceKey: 'key_a', connected: connA.signal };
            },
        },
        agent,
        windows: () => windows,
        usable: win => !win.isDestroyed(),
        retryBaseMs: 50,
        retryMaxMs: 100,
    });

    try {
        controllers.sync();
        await waitFor(() => relayMessages.length >= 1, 'hello message');
        assert.equal(relayMessages[0].type, 'hello');
        const ws = relaySockets[0];

        // Ambiguous two-window context fails closed.
        const ctx = {
            daemonId: DAEMON_A,
            projectId: 'prj_a',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            chatId: 'cht_1',
        };
        controllers.setPanelContext(win1.id, ctx);
        controllers.setPanelContext(win2.id, ctx);
        ws.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_ambig',
                leaseId: 'lse_ambig',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: siteUrl },
            })
        );
        await waitFor(() => relayMessages.length >= 2, 'ambiguous refusal');
        assert.equal(relayMessages[1].actionId, 'act_ambig');
        assert.ok(relayMessages[1].error);

        // Unique window opens a real routed BrowserViews tab through openBrowserProxy.
        controllers.setPanelContext(win2.id, null);
        ws.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_open',
                leaseId: 'lse_live',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: siteUrl },
            })
        );
        await waitFor(() => relayMessages.length >= 3, 'open result');
        assert.equal(relayMessages[2].actionId, 'act_open');
        assert.equal(relayMessages[2].error, undefined);
        assert.equal(relayMessages[2].result.title, 'Routed Composition');

        // Hide/switch panel context on win1: follow-up observe still succeeds on the retained window/lease!
        controllers.setPanelContext(win1.id, null);
        ws.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_observe',
                leaseId: 'lse_live',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'observe' },
            })
        );
        await waitFor(() => relayMessages.length >= 4, 'observe after hide');
        assert.equal(relayMessages[3].actionId, 'act_observe');
        assert.equal(relayMessages[3].error, undefined);
        assert.match(relayMessages[3].result.text || '', /Remote tab live/);

        // Disconnecting workspace immediately tears down the controller and socket.
        const closed = new Promise(resolve => ws.once('close', resolve));
        connA.abort();
        await closed;
        process.stderr.write(
            'CLO-1040 hidden Electron composition check passed (ambiguous refusal, open, observe-after-hide, disconnect teardown)\n'
        );
    } finally {
        controllers.dispose();
        deviceBrowsers.windowClosed(win1);
        deviceBrowsers.windowClosed(win2);
        win1.destroy();
        win2.destroy();
        await new Promise(resolve => wss.close(() => relayServer.close(resolve)));
        await new Promise(resolve => site.close(resolve));
    }
}

app.whenReady()
    .then(run)
    .then(() => app.exit(0))
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
