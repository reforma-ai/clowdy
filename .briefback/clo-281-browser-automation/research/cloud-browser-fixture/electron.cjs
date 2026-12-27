const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, X509Certificate } = require('node:crypto');
const { lookup } = require('node:dns/promises');
const { readFileSync } = require('node:fs');
const { createServer: createHttpServer, request: httpRequest } = require('node:http');
const https = require('node:https');
const { connect: netConnect } = require('node:net');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');

const root = process.env.CLO1010_DIR;
assert(root && path.isAbsolute(root), 'CLO1010_DIR must be an absolute path');

const { BrowserViews, disableSpeculativeDns, installBrowserPermissions } = require(path.join(root, 'views.cjs'));
const {
    openBrowserProxy,
    configureBrowserProxy,
    createCloudBrowserConnector,
    openCloudBrowserProxy,
    WebSocket,
    WebSocketServer,
} = require(path.join(root, 'desktop.cjs'));

const relayPort = Number(process.env.CLO1010_RELAY_PORT);
const httpPort = Number(process.env.CLO1010_HTTP_PORT);
const tlsPort = Number(process.env.CLO1010_TLS_PORT);
const disallowedPort = Number(process.env.CLO1010_DISALLOWED_PORT);
const workerContainer = process.env.CLO1010_WORKER_CONTAINER;
const workerIp = process.env.CLO1010_WORKER_IP;
const relayIp = process.env.CLO1010_RELAY_IP;

const relayUrl = `https://127.0.0.1:${relayPort}`;
const ca = readFileSync(path.join(root, 'certs', 'ca.crt'), 'utf8');
const workerLeafCert = new X509Certificate(readFileSync(path.join(root, 'certs', 'worker.crt')));
const state = JSON.parse(readFileSync(path.join(root, 'state', 'relay-ready.json'), 'utf8'));
const workerInfo = JSON.parse(readFileSync(path.join(root, 'state', 'worker-a.json'), 'utf8'));

app.setPath('userData', path.join(root, 'profile'));
app.commandLine.appendSwitch('site-per-process');
disableSpeculativeDns(app.commandLine);
app.on('window-all-closed', () => {});
setTimeout(() => {
    console.error('Electron CLO-1010 fixture timed out');
    app.exit(1);
}, 75_000).unref();

function stats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const pct = p => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return {
        n: values.length,
        minMs: Number(sorted[0].toFixed(2)),
        p50Ms: Number(pct(50).toFixed(2)),
        p95Ms: Number(pct(95).toFixed(2)),
        maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
        meanMs: Number(mean.toFixed(2)),
    };
}

function relayHttp(method, urlPath, token, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                host: '127.0.0.1',
                port: relayPort,
                method,
                path: urlPath,
                ca,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                },
            },
            res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        if (body !== undefined) req.write(JSON.stringify(body));
        req.end();
    });
}

function proxyHttp(proxyPort, targetUrl, authHeader) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const req = httpRequest(
            {
                host: '127.0.0.1',
                port: proxyPort,
                method: 'GET',
                path: targetUrl,
                headers: {
                    Host: parsed.host,
                    ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
                },
            },
            res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const buf = Buffer.concat(chunks);
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        buffer: buf,
                        text: buf.toString('utf8'),
                    });
                });
                res.on('error', reject);
            }
        );
        req.setTimeout(10_000, () => req.destroy(new Error(`Proxy request timed out: ${targetUrl}`)));
        req.on('error', reject);
        req.end();
    });
}

function openConnectWs(proxyPort, targetHost, targetPort, wsPath, authHeader) {
    return new Promise((resolve, reject) => {
        const req = httpRequest({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'CONNECT',
            path: `${targetHost}:${targetPort}`,
            headers: {
                Host: `${targetHost}:${targetPort}`,
                'Proxy-Authorization': authHeader,
            },
        });
        req.on('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                return reject(new Error(`CONNECT failed with ${res.statusCode}`));
            }
            const ws = new WebSocket(`ws://${targetHost}:${targetPort}${wsPath}`, {
                createConnection: () => socket,
            });
            ws.once('open', () => resolve(ws));
            ws.once('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

function wsEcho(ws, text) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`WebSocket echo timed out for ${text}`));
        }, 5000);
        const onMsg = data => {
            cleanup();
            resolve(String(data));
        };
        const onClose = (code, reason) => {
            cleanup();
            reject(new Error(`WebSocket closed (${code} ${String(reason)})`));
        };
        const onErr = err => {
            cleanup();
            reject(err);
        };
        const cleanup = () => {
            clearTimeout(timer);
            ws.off('message', onMsg);
            ws.off('close', onClose);
            ws.off('error', onErr);
        };
        ws.once('message', onMsg);
        ws.once('close', onClose);
        ws.once('error', onErr);
        ws.send(text);
    });
}

function waitWsClose(ws, timeoutMs = 5000) {
    const started = performance.now();
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(0);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WebSocket did not close within timeout')), timeoutMs);
        ws.once('close', () => {
            clearTimeout(timer);
            resolve(performance.now() - started);
        });
    });
}

async function makeViews(partition) {
    const window = new BrowserWindow({ show: false, focusable: false, x: -3000, width: 640, height: 480 });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<title>fixture host</title>');
    window.showInactive();
    assert.equal(window.isFocused(), false);
    installBrowserPermissions(partition, () => window);
    const views = new BrowserViews(window, partition, () => {});
    views.execute({ type: 'space', space: 'fixture' });
    return { window, views };
}

async function waitForHealth(token, machineId) {
    for (let i = 0; i < 100; i++) {
        const res = await relayHttp('GET', `/v1/machines/${machineId}/daemon/v1/health`, token);
        if (res.status === 200) return JSON.parse(res.body);
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Machine ${machineId} did not become healthy`);
}

function basicAuthOf(proxy) {
    const creds = proxy.authenticate({
        isProxy: true,
        host: '127.0.0.1',
        port: proxy.port,
        scheme: 'basic',
        realm: 'clowdy-remote',
    });
    assert(creds, 'Proxy must issue Basic credentials for its own challenge');
    return `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;
}

async function expectConnectorStatus(options, host, port, expectedStatus, label) {
    const connector = createCloudBrowserConnector(options);
    let caught;
    try {
        const stream = await connector(host, port, AbortSignal.timeout(5000));
        stream.destroy();
    } catch (error) {
        caught = error;
    }
    assert(caught, `Expected rejection (${expectedStatus}) for ${label}`);
    assert.equal(
        caught.statusCode,
        expectedStatus,
        `Expected HTTP ${expectedStatus} for ${label}, got ${caught.statusCode}: ${caught.message} ${caught.body ?? ''}`
    );
    console.log(`PASS ${label} -> HTTP ${caught.statusCode}`);
}

async function run() {
    // Start Desktop loopback marker server on the SAME port as the worker's loopback marker server.
    let desktopRequests = 0;
    let desktopUpgrades = 0;
    const desktopUrls = [];
    const desktopServer = createHttpServer((req, res) => {
        desktopRequests++;
        desktopUrls.push(req.url);
        if (req.url === '/subresource.js') {
            res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
            return res.end('window.subresourceMarker = "desktop";');
        }
        if (req.url === '/page') {
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
            return res.end(
                '<!doctype html><title>desktop</title><link rel="icon" href="data:,"><script src="/subresource.js"></script>'
            );
        }
        res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end('desktop');
    });
    const desktopWss = new WebSocketServer({ noServer: true });
    desktopWss.on('connection', ws => {
        ws.on('message', msg => ws.send(`desktop:${String(msg)}`));
    });
    desktopServer.on('upgrade', (req, socket, head) => {
        desktopUpgrades++;
        if (req.url !== '/socket') return socket.destroy();
        desktopWss.handleUpgrade(req, socket, head, ws => desktopWss.emit('connection', ws, req));
    });
    await new Promise((resolve, reject) => {
        desktopServer.once('error', reject);
        desktopServer.listen(httpPort, '127.0.0.1', resolve);
    });

    // Ensure both worker-a and worker-legacy are connected and ready at the relay.
    const healthA = await waitForHealth(state.aliceToken, state.machineId);
    assert(
        Array.isArray(healthA.workspace?.operations) && healthA.workspace.operations.includes('browser-tcp'),
        `Expected worker-a to negotiate browser-tcp, got ${JSON.stringify(healthA.workspace)}`
    );
    const healthLegacy = await waitForHealth(state.aliceToken, state.legacyMachineId);
    assert(
        Array.isArray(healthLegacy.workspace?.operations) && !healthLegacy.workspace.operations.includes('browser-tcp'),
        `Expected legacy worker NOT to negotiate browser-tcp, got ${JSON.stringify(healthLegacy.workspace)}`
    );
    console.log('PASS relay negotiated browser-tcp with adapted worker and withheld it from unmodified worker');

    // Confirm remote-only names fail Desktop DNS resolution.
    for (const remoteHost of ['remote-worker.test', 'egress.probe.test']) {
        let failed = false;
        try {
            await lookup(remoteHost);
        } catch {
            failed = true;
        }
        assert(failed, `Desktop unexpectedly resolved remote-only host ${remoteHost}`);
    }
    console.log('PASS remote-only names (remote-worker.test, egress.probe.test) fail Desktop DNS lookup');

    // --- Phase 1: Relay & Worker Admission / Authorization / Fail-Closed Checks ---
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: 'invalid-token', ca },
        'localhost',
        httpPort,
        401,
        'unauthenticated bearer rejected by relay'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceUntrustedToken, ca },
        'localhost',
        httpPort,
        403,
        'unapproved owner client rejected by relay client trust'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.bobToken, ca },
        'localhost',
        httpPort,
        404,
        'non-owner org member (with own approved client) rejected by relay'
    );
    await expectConnectorStatus(
        {
            relayUrl,
            machineId: state.machineId,
            token: state.aliceToken,
            ca,
            extraHeaders: { origin: 'https://evil.invalid' },
        },
        'localhost',
        httpPort,
        403,
        'cross-origin web Origin header rejected by relay'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken, ca, subprotocol: 'wrong.proto' },
        'localhost',
        httpPort,
        400,
        'wrong WebSocket subprotocol rejected by relay'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.legacyMachineId, token: state.aliceToken, ca },
        'localhost',
        httpPort,
        400,
        'unmodified legacy worker without browser-tcp capability rejected by relay'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken, ca },
        '127.0.0.1',
        disallowedPort,
        403,
        'disallowed worker loopback port rejected fail-closed by worker allowlist'
    );
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken, ca },
        'blocked.invalid',
        80,
        403,
        'disallowed external hostname rejected fail-closed by worker allowlist'
    );

    const proxy1Lifetime = new AbortController();
    const proxy1 = await openCloudBrowserProxy(
        { relayUrl, machineId: state.machineId, token: state.aliceToken, ca },
        proxy1Lifetime.signal
    );
    const proxy1Auth = basicAuthOf(proxy1);

    // Desktop proxy rejects unauthenticated callers with 407 and strips Proxy-Authorization upstream.
    const unauth = await proxyHttp(proxy1.port, `http://localhost:${httpPort}/`);
    assert.equal(unauth.status, 407, `Expected 407 without credentials, got ${unauth.status}`);
    const stripped = await proxyHttp(proxy1.port, `http://localhost:${httpPort}/proxy-header`, proxy1Auth);
    assert.equal(stripped.status, 200);
    assert.equal(stripped.text, 'false', 'Worker target must not receive Proxy-Authorization header');
    console.log('PASS Desktop proxy returns 407 without credentials and strips Proxy-Authorization upstream');

    // --- Phase 2: Real Electron BrowserViews + configureBrowserProxy End-to-End Checks ---
    const localPartition = session.fromPartition('persist:clo1010-local');
    const cloudPartition = session.fromPartition('persist:clo1010-cloud-a');
    await configureBrowserProxy(cloudPartition, proxy1);
    cloudPartition.setCertificateVerifyProc((req, cb) => {
        if (req.hostname === 'remote-worker.test') {
            const actual = new X509Certificate(req.certificate.data);
            return cb(actual.fingerprint256 === workerLeafCert.fingerprint256 ? 0 : -2);
        }
        cb(-3);
    });

    const localHost = await makeViews(localPartition);
    const cloudHost = await makeViews(cloudPartition);

    const localOrigin = `http://localhost:${httpPort}`;
    const localTab = localHost.views.agentTab('fixture').contents;
    await localTab.loadURL(`${localOrigin}/page`);
    assert.equal(localTab.getTitle(), 'desktop');
    const localSub = await localTab.executeJavaScript('window.subresourceMarker');
    assert.equal(localSub, 'desktop');
    console.log('PASS Desktop local partition reads "desktop" from localhost');

    const beforeRemote = { requests: desktopRequests, upgrades: desktopUpgrades };

    const cloudTab = cloudHost.views.agentTab('fixture').contents;
    await cloudTab.loadURL(`${localOrigin}/page`);
    assert.equal(cloudTab.getTitle(), 'remote-worker');
    const cloudCheck = await cloudTab.executeJavaScript(`(async () => {
        const sub = window.subresourceMarker;
        const pageFetch = await fetch('/', { cache: 'no-store' }).then(r => r.text());
        const dedicated = await new Promise((resolve, reject) => {
            const w = new Worker('/dedicated.js');
            w.onmessage = e => { w.terminate(); resolve(e.data); };
            w.onerror = () => reject(new Error('DedicatedWorker error'));
            w.postMessage('/');
        });
        const shared = await new Promise((resolve, reject) => {
            const w = new SharedWorker('/shared.js');
            w.port.onmessage = e => resolve(e.data);
            w.onerror = () => reject(new Error('SharedWorker error'));
            w.port.start();
            w.port.postMessage('/');
        });
        const wsReplies = await new Promise((resolve, reject) => {
            const ws = new WebSocket('ws://localhost:${httpPort}/socket');
            const out = [];
            ws.onopen = () => ws.send('ping-1');
            ws.onmessage = e => {
                out.push(e.data);
                if (out.length === 1) ws.send('ping-2');
                else if (out.length === 2) ws.send('ping-3');
                else { ws.close(); resolve(out); }
            };
            ws.onerror = () => reject(new Error('WS error'));
        });
        return { sub, pageFetch, dedicated, shared, wsReplies };
    })()`);
    assert.equal(cloudCheck.sub, 'remote-worker');
    assert.equal(cloudCheck.pageFetch, 'remote-worker');
    assert.equal(cloudCheck.dedicated, 'remote-worker');
    assert.equal(cloudCheck.shared, 'remote-worker');
    assert.deepEqual(cloudCheck.wsReplies, ['remote-worker:ping-1', 'remote-worker:ping-2', 'remote-worker:ping-3']);
    await cloudTab.loadURL(`http://127.0.0.1:${httpPort}/page`);
    assert.equal(cloudTab.getTitle(), 'remote-worker');
    assert.equal(await cloudTab.executeJavaScript('window.subresourceMarker'), 'remote-worker');
    console.log('PASS Cloud Electron partition reads "remote-worker" on localhost, 127.0.0.1, workers, and plain WebSocket');

    // Remote-only named route over HTTP and HTTPS + WSS (HTTP CONNECT) in Electron.
    const namedHttp = await proxyHttp(proxy1.port, `http://remote-worker.test:${httpPort}/`, proxy1Auth);
    assert.equal(namedHttp.status, 200);
    assert.equal(namedHttp.text, 'remote-worker');

    await cloudTab.loadURL(`https://remote-worker.test:${tlsPort}/page`);
    assert.equal(cloudTab.getTitle(), 'remote-worker');
    const tlsSub = await cloudTab.executeJavaScript('window.subresourceMarker');
    assert.equal(tlsSub, 'remote-worker');
    const wssReplies = await cloudTab.executeJavaScript(`(async () => {
        return await new Promise((resolve, reject) => {
            const ws = new WebSocket('wss://remote-worker.test:${tlsPort}/socket');
            const out = [];
            ws.onopen = () => ws.send('tls-1');
            ws.onmessage = e => {
                out.push(e.data);
                if (out.length === 1) ws.send('tls-2');
                else if (out.length === 2) ws.send('tls-3');
                else { ws.close(); resolve(out); }
            };
            ws.onerror = () => reject(new Error('WSS error'));
        });
    })()`);
    assert.deepEqual(wssReplies, ['remote-worker:tls-1', 'remote-worker:tls-2', 'remote-worker:tls-3']);
    console.log('PASS remote-only name resolves on worker over HTTP, HTTPS (CONNECT), and WSS');

    // Separate egress listener confirms worker device source address (not relay, not Desktop).
    const egress = await proxyHttp(proxy1.port, `http://egress.probe.test:${httpPort}/`, proxy1Auth);
    assert.equal(egress.status, 200);
    assert.equal(egress.text, `egress:${workerIp}`, `Expected egress from worker ${workerIp}, got ${egress.text}`);
    assert.notEqual(workerIp, relayIp, 'Worker and relay must have distinct Docker bridge IPs');
    console.log(`PASS egress.probe.test observed worker source IP ${workerIp} (relay IP is ${relayIp})`);

    // Multi-window credit flow control check: 1 MiB > 256 KiB tunnel WINDOW.
    const large = await proxyHttp(proxy1.port, `http://localhost:${httpPort}/large`, proxy1Auth);
    assert.equal(large.status, 200);
    assert.equal(large.buffer.length, 1024 * 1024);
    const actualSha = createHash('sha256').update(large.buffer).digest('hex');
    assert.equal(actualSha, workerInfo.largeSha256, '1 MiB streamed body SHA-256 mismatch');
    console.log('PASS 1 MiB streaming transfer matched SHA-256 across 4x tunnel credit windows');

    // Verify another Electron partition cannot reuse or borrow credentials for proxy1.
    {
        const otherPartition = session.fromPartition('persist:clo1010-unregistered');
        await assert.rejects(configureBrowserProxy(otherPartition, proxy1), /already assigned/);
        await otherPartition.setProxy({
            mode: 'fixed_servers',
            proxyRules: `127.0.0.1:${proxy1.port}`,
            proxyBypassRules: '<-loopback>',
        });
        await otherPartition.forceReloadProxyConfig();
        const otherHost = await makeViews(otherPartition);
        const otherTab = otherHost.views.agentTab('fixture').contents;
        let sawChallenge = false;
        const onLogin = (_event, contents, _details, auth) => {
            if (contents === otherTab && auth.isProxy && auth.port === proxy1.port) sawChallenge = true;
        };
        app.on('login', onLogin);
        try {
            await otherTab.loadURL(`${localOrigin}/page`).catch(() => {});
            assert(sawChallenge, 'Unregistered partition must hit proxy authentication challenge');
            assert.notEqual(otherTab.getTitle(), 'remote-worker');
            assert.notEqual(otherTab.getTitle(), 'desktop');
        } finally {
            app.removeListener('login', onLogin);
            otherHost.views.dispose();
            otherHost.window.destroy();
        }
        console.log('PASS unregistered Electron partition cannot borrow Cloud proxy credentials');
    }

    assert.equal(
        desktopRequests,
        beforeRemote.requests,
        `Desktop listener received remote HTTP request(s): ${JSON.stringify(desktopUrls.slice(beforeRemote.requests))}`
    );
    assert.equal(desktopUpgrades, beforeRemote.upgrades, 'Desktop listener received remote WS upgrade(s)');
    console.log('PASS Desktop loopback listener recorded 0 requests and 0 upgrades during all remote checks');

    // --- Phase 3: Controlled Latency Measurements ---
    const directProxy = await openBrowserProxy(
        (host, port, signal) =>
            new Promise((resolve, reject) => {
                const s = netConnect({ host, port });
                const onAbort = () => {
                    s.destroy();
                    reject(new Error('Aborted'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
                s.once('connect', () => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(s);
                });
                s.once('error', err => {
                    signal.removeEventListener('abort', onAbort);
                    reject(err);
                });
            })
    );
    const directAuth = basicAuthOf(directProxy);

    const SAMPLES = 25;
    const WARMUP = 5;

    const measure = async (n, fn) => {
        for (let i = 0; i < WARMUP; i++) await fn();
        const times = [];
        for (let i = 0; i < n; i++) {
            const t0 = performance.now();
            await fn();
            times.push(performance.now() - t0);
        }
        return stats(times);
    };

    const directHttpStats = await measure(SAMPLES, async () => {
        const res = await proxyHttp(directProxy.port, `http://127.0.0.1:${httpPort}/`, directAuth);
        assert.equal(res.status, 200);
        assert.equal(res.text, 'desktop');
    });

    const cloudHttpStats = await measure(SAMPLES, async () => {
        const res = await proxyHttp(proxy1.port, `http://127.0.0.1:${httpPort}/`, proxy1Auth);
        assert.equal(res.status, 200);
        assert.equal(res.text, 'remote-worker');
    });

    const directWs = await openConnectWs(directProxy.port, '127.0.0.1', httpPort, '/socket', directAuth);
    const directWsStats = await measure(SAMPLES, async () => {
        const reply = await wsEcho(directWs, 'bench');
        assert.equal(reply, 'desktop:bench');
    });
    directWs.close();

    const cloudWs = await openConnectWs(proxy1.port, '127.0.0.1', httpPort, '/socket', proxy1Auth);
    const cloudWsStats = await measure(SAMPLES, async () => {
        const reply = await wsEcho(cloudWs, 'bench');
        assert.equal(reply, 'remote-worker:bench');
    });
    cloudWs.close();

    const largeTimes = [];
    for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res = await proxyHttp(proxy1.port, `http://127.0.0.1:${httpPort}/large`, proxy1Auth);
        assert.equal(res.buffer.length, 1024 * 1024);
        largeTimes.push(performance.now() - t0);
    }
    const largeStats = stats(largeTimes);
    await directProxy.close();

    // Empirical check of existing per-actor stream quota (MAX_ACTOR_STREAMS = 12 in wire.ts).
    {
        const quotaConnector = createCloudBrowserConnector({
            relayUrl,
            machineId: state.machineId,
            token: state.aliceToken,
            ca,
        });
        const held = [];
        try {
            let hit409;
            for (let i = 0; i < 13; i++) {
                try {
                    held.push(await quotaConnector('127.0.0.1', httpPort, AbortSignal.timeout(5000)));
                } catch (err) {
                    hit409 = err;
                    break;
                }
            }
            assert(held.length >= 1 && held.length <= 12, `Expected 1..12 streams before quota, got ${held.length}`);
            assert(hit409 && hit409.statusCode === 409, `Expected 409 at quota limit, got ${hit409}`);
            console.log(
                `PASS one-WS-per-TCP hit existing MAX_ACTOR_STREAMS=12 quota after ${held.length} new streams (${12 - held.length} already held by idle Electron tab) -> HTTP 409`
            );
        } finally {
            for (const s of held) s.destroy();
            await new Promise(r => setTimeout(r, 100));
        }
    }

    // --- Phase 4: Identity, Generation, Revocation & Disconnect Cutoff (Zero Fallback!) ---
    const beforeCutoff = { requests: desktopRequests, upgrades: desktopUpgrades };

    // 4.1 Client session revocation cuts off a live WebSocket immediately and rejects new opens.
    // Open a live WebSocket inside Electron's cloudTab as well as a programmatic CONNECT WebSocket.
    await cloudTab.loadURL(`${localOrigin}/page`);
    assert.equal(cloudTab.getTitle(), 'remote-worker');
    const electronWsReady = await cloudTab.executeJavaScript(`new Promise((resolve, reject) => {
        window.__clo1010WsClosed = null;
        const ws = new WebSocket('ws://localhost:${httpPort}/socket');
        ws.onopen = () => ws.send('electron-pre-revoke');
        ws.onmessage = e => resolve(e.data);
        ws.onclose = e => { window.__clo1010WsClosed = { code: e.code, wasClean: e.wasClean }; };
        ws.onerror = () => {};
        setTimeout(() => reject(new Error('Electron WS open timed out')), 4000);
    })`);
    assert.equal(electronWsReady, 'remote-worker:electron-pre-revoke');
    const liveRevokeWs = await openConnectWs(proxy1.port, '127.0.0.1', httpPort, '/socket', proxy1Auth);
    assert.equal(await wsEcho(liveRevokeWs, 'pre-revoke'), 'remote-worker:pre-revoke');
    const revokeClosePromise = waitWsClose(liveRevokeWs, 4000);
    const revokeRes = await relayHttp('POST', '/v1/session/revoke', state.aliceToken);
    assert.equal(revokeRes.status, 200, `Session revoke failed: ${revokeRes.status} ${revokeRes.body}`);
    const revokeCloseMs = await revokeClosePromise;
    const electronClosed = await cloudTab.executeJavaScript(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 4000;
        const poll = () => {
            if (window.__clo1010WsClosed) return resolve(window.__clo1010WsClosed);
            if (Date.now() > deadline) return reject(new Error('Electron WS did not close on revocation'));
            setTimeout(poll, 20);
        };
        poll();
    })`);
    assert.equal(electronClosed.wasClean, false, `Expected abnormal WS close in Electron, got ${JSON.stringify(electronClosed)}`);
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken, ca },
        '127.0.0.1',
        httpPort,
        401,
        'revoked owner token rejected immediately'
    );
    const afterRevokeProxy = await proxyHttp(proxy1.port, `http://127.0.0.1:${httpPort}/`, proxy1Auth);
    assert.equal(afterRevokeProxy.status, 502);
    console.log(
        `PASS session revocation closed programmatic WS (${revokeCloseMs.toFixed(1)} ms) and Electron WS (code=${electronClosed.code}, wasClean=${electronClosed.wasClean}) and blocked new streams`
    );

    // 4.2 Worker generation replacement on BackendDaemonTunnel.open closes old generation streams.
    const proxy2Lifetime = new AbortController();
    const proxy2 = await openCloudBrowserProxy(
        { relayUrl, machineId: state.machineId, token: state.aliceToken2, ca },
        proxy2Lifetime.signal
    );
    const proxy2Auth = basicAuthOf(proxy2);
    const liveGenWs = await openConnectWs(proxy2.port, '127.0.0.1', httpPort, '/socket', proxy2Auth);
    assert.equal(await wsEcho(liveGenWs, 'pre-gen'), 'remote-worker:pre-gen');
    const genClosePromise = waitWsClose(liveGenWs, 5000);
    execFileSync('docker', [
        'exec',
        '-d',
        '-e',
        'REPLACE_MODE=1',
        '-e',
        'WORKER_GEN=gen-2',
        workerContainer,
        'bun',
        '/work/worker.js',
    ]);
    const genCloseMs = await genClosePromise;
    // Wait for replacement worker peer to finish bound/ready handshake, then verify traffic routes through new generation.
    const healthGen2 = await waitForHealth(state.aliceToken2, state.machineId);
    assert.equal(healthGen2.ok, true);
    const afterReplace = await proxyHttp(proxy2.port, `http://127.0.0.1:${httpPort}/`, proxy2Auth);
    assert.equal(afterReplace.status, 200);
    assert.equal(afterReplace.text, 'remote-worker');
    console.log(`PASS worker generation replacement closed prior stream in ${genCloseMs.toFixed(1)} ms and resumed on new peer`);

    // 4.3 Worker container disconnect drops live WebSocket, fails new requests, and disabled proxy holds port with 503.
    const liveKillWs = await openConnectWs(proxy2.port, '127.0.0.1', httpPort, '/socket', proxy2Auth);
    assert.equal(await wsEcho(liveKillWs, 'pre-kill'), 'remote-worker:pre-kill');
    const killClosePromise = waitWsClose(liveKillWs, 5000);
    execFileSync('docker', ['rm', '-f', workerContainer], { stdio: 'ignore' });
    const killCloseMs = await killClosePromise;
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken2, ca },
        '127.0.0.1',
        httpPort,
        409,
        'disconnected worker rejected with 409 offline'
    );
    const afterKillProxy = await proxyHttp(proxy2.port, `http://127.0.0.1:${httpPort}/`, proxy2Auth);
    assert.equal(afterKillProxy.status, 502);
    // Electron tab bound to proxy1 fails closed on HTTPS CONNECT (ERR_TUNNEL_CONNECTION_FAILED) and returns 502 on HTTP with zero Desktop fallback.
    await assert.rejects(
        cloudTab.loadURL(`https://remote-worker.test:${tlsPort}/page`),
        error => error && typeof error.code === 'string' && error.code.startsWith('ERR_')
    );
    await cloudTab.loadURL(`${localOrigin}/page`).catch(() => {});
    assert.notEqual(cloudTab.getTitle(), 'desktop', 'Routed Electron tab must never fall back to Desktop');
    assert.notEqual(cloudTab.getTitle(), 'remote-worker', 'Disconnected route must not serve stale remote marker');
    proxy2Lifetime.abort();
    const afterDisable = await proxyHttp(proxy2.port, `http://127.0.0.1:${httpPort}/`, proxy2Auth);
    assert.equal(afterDisable.status, 503, 'Disabled proxy must retain its port and return 503');
    console.log(
        `PASS worker disconnect closed live WebSocket in ${killCloseMs.toFixed(1)} ms; disabled proxy held port returning 503`
    );

    // 4.4 Machine revocation removes enrollment and rejects subsequent opens with 404.
    const deleteMachineRes = await relayHttp('DELETE', `/v1/machines/${state.machineId}`, state.aliceToken2);
    assert.equal(deleteMachineRes.status, 200);
    await expectConnectorStatus(
        { relayUrl, machineId: state.machineId, token: state.aliceToken2, ca },
        '127.0.0.1',
        httpPort,
        404,
        'revoked machine enrollment rejected with 404'
    );

    assert.equal(
        desktopRequests,
        beforeCutoff.requests,
        `Desktop listener saw fallback HTTP request during cutoff: ${JSON.stringify(desktopUrls.slice(beforeCutoff.requests))}`
    );
    assert.equal(desktopUpgrades, beforeCutoff.upgrades, 'Desktop listener saw fallback WS upgrade during cutoff');
    console.log('PASS Desktop loopback listener recorded 0 fallback requests during revocation, replacement, and disconnect');

    const metrics = {
        directProxyHttpNewConn: directHttpStats,
        cloudRelayHttpNewConn: cloudHttpStats,
        directProxyWsEcho: directWsStats,
        cloudRelayWsEcho: cloudWsStats,
        cloudRelay1MiBStream: {
            ...largeStats,
            p50MiBPerSec: Number((1000 / largeStats.p50Ms).toFixed(2)),
        },
        cutoffMs: {
            sessionRevokeCloseMs: Number(revokeCloseMs.toFixed(2)),
            workerGenerationReplaceCloseMs: Number(genCloseMs.toFixed(2)),
            workerDisconnectCloseMs: Number(killCloseMs.toFixed(2)),
        },
    };
    console.log(`METRICS ${JSON.stringify(metrics)}`);

    await proxy1.close();
    await proxy2.close();
    localHost.views.dispose();
    cloudHost.views.dispose();
    localHost.window.destroy();
    cloudHost.window.destroy();
    desktopWss.close();
    await new Promise(resolve => desktopServer.close(resolve));
    app.exit(0);
}

app.whenReady()
    .then(run)
    .catch(error => {
        console.error('CLO-1010 fixture failed:', error);
        app.exit(1);
    });
