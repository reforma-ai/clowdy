const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID, X509Certificate } = require('node:crypto');
const { lookup } = require('node:dns/promises');
const { EventEmitter, once } = require('node:events');
const { readFileSync, writeFileSync } = require('node:fs');
const { createServer: createHttpServer, request } = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, net, session } = require('electron');

const root = process.env.CLO932_DIR;
assert(root && path.isAbsolute(root));
const { BrowserViews, disableSpeculativeDns, installBrowserPermissions } = require(path.join(root, 'views.cjs'));
const { BrowserAgent } = require(path.join(root, 'agent.cjs'));
const { configureBrowserProxy, RemoteConnection, KnownHosts, nodeSshRunner, sshPaths, getLoopback, freeLoopbackPort, holdLoopbackPort } =
    require(path.join(root, 'connection.cjs'));
const connections = [];
const name = process.env.CLO932_NAME;
const port = Number(process.env.CLO932_HTTP);
const tlsPort = Number(process.env.CLO932_TLS);
const origin = `http://localhost:${port}`;
const page = `${origin}/page`;

app.setPath('userData', path.join(root, 'profile'));
app.commandLine.appendSwitch('site-per-process');
disableSpeculativeDns(app.commandLine);
app.on('window-all-closed', () => {});
setTimeout(() => {
    console.error('Electron fixture timed out');
    app.exit(1);
}, 55_000).unref();

async function listen(server, wantedPort = 0) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(wantedPort, '127.0.0.1', resolve);
    });
    return server.address().port;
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
    return views;
}

function newConnection(label, afterDiscovery) {
    const config = path.join(root, `ssh-${label}.conf`);
    const ssh = nodeSshRunner();
    const known = new KnownHosts(path.join(root, 'known_hosts'));
    const args = ['-F', config, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none'];
    const lifecycle = new EventEmitter();
    let carrier;
    const connection = new RemoteConnection({
        id: `env_fixture_${label}`,
        name: `Peer ${label}`,
        host: `fixture-${label}`,
        dataDir: '/tmp/clowdy-fixture-daemon',
    }, {
        runner: {
            async run(program, options, control) {
                const result = await ssh.run(program, program === 'ssh' ? [...args, ...options] : options, control);
                if (result.code === 0 && program === 'ssh' && control.input !== undefined) afterDiscovery?.();
                return result;
            },
            start: options => (carrier = ssh.start([...args, ...options])),
        },
        paths: sshPaths(known.file, process.platform, root),
        known,
        get: (port, route, options) => {
            assert(options.socketPath, 'browser carrier must verify the daemon through a private socket');
            return getLoopback(port, route, options);
        },
        freePort: freeLoopbackPort,
        hold: holdLoopbackPort,
        browserEgress: true,
        now: Date.now,
        timings: { backoffMinMs: 300, backoffMaxMs: 1200 },
        log: () => {},
    }, {
        status: status => lifecycle.emit(status.state),
        address: () => {},
    });
    connections.push(connection);
    return { connection, lifecycle, disconnectCarrier: () => carrier.kill() };
}

async function remoteSession(label) {
    const route = newConnection(label);
    const { connection } = route;
    assert.equal(connection.openBrowserProxy(), undefined);
    const state = await connection.start();
    assert.equal(state.state, 'connected', `fixture peer ${label} did not bind: ${JSON.stringify(state)}`);
    const lifetime = new AbortController();
    const proxy = await connection.openBrowserProxy(lifetime.signal);
    assert(proxy, 'the verified daemon connection should own a browser proxy');
    const partition = session.fromPartition(`persist:fixture-peer-${label}`);
    await configureBrowserProxy(partition, proxy);
    return { ...route, partition, lifetime, proxy };
}

async function checkDiscoveryRetarget(aConfig, originalAConfig, bConfig) {
    const bPort = bConfig.match(/^\s*Port (\d+)$/m)?.[1];
    assert(bPort, 'expected the second SSH peer port');
    const { connection } = newConnection('a', () => {
        // Route to B despite the explicit account and port. B is also in the shared fixture trust file.
        writeFileSync(aConfig, `${originalAConfig}\n    ProxyCommand /usr/bin/nc 127.0.0.1 ${bPort}\n`);
    });
    try {
        const state = await connection.start();
        assert.equal(state.state, 'failed', JSON.stringify(state));
        assert.equal(state.failure, 'host-key-changed', JSON.stringify(state));
        assert.equal(connection.openBrowserProxy(), undefined);
        console.log('PASS an already trusted second peer cannot replace the pinned peer between discovery and carrier startup');
    } finally {
        writeFileSync(aConfig, originalAConfig);
        await connection.stop();
    }
}

async function checkRevokedPeer(aConfig) {
    const peerPort = aConfig.match(/^\s*Port (\d+)$/m)?.[1];
    const file = path.join(root, 'known_hosts');
    const original = readFileSync(file, 'utf8');
    const entry = original.split('\n').find(line => line.startsWith(`[127.0.0.1]:${peerPort} `));
    assert(entry, 'expected the trusted key for peer A');
    const { connection } = newConnection('a');
    writeFileSync(file, `${original}@revoked ${entry}\n`);
    try {
        const state = await connection.start();
        assert.equal(state.state, 'failed', JSON.stringify(state));
        assert.equal(state.failure, 'host-key-changed', JSON.stringify(state));
        assert.equal(connection.openBrowserProxy(), undefined);
        console.log('PASS the carrier respects OpenSSH host-key revocation');
    } finally {
        writeFileSync(file, original);
        await connection.stop();
    }
}

function proxyRequest(port, url, headers = {}, body) {
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: url, method: body === undefined ? 'GET' : 'POST', headers: { Host: new URL(url).host, ...headers } }, response => {
            response.setEncoding('utf8');
            let data = '';
            response.on('data', chunk => { data += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, body: data }));
            response.on('error', reject);
        });
        req.setTimeout(3000, () => req.destroy(new Error('Proxy request timed out')));
        req.on('error', reject);
        req.end(body);
    });
}

function execute(contents, script) {
    return contents.executeJavaScript(script);
}

function openTab(views) {
    return views.agentTab('fixture').contents;
}

async function checkProxyCredentialsStayInPartition(proxy) {
    const proxyPort = proxy.port;
    const other = session.fromPartition('unregistered-fixture');
    await assert.rejects(configureBrowserProxy(other, proxy), /already assigned/);
    await other.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${proxyPort}`, proxyBypassRules: '<-loopback>' });
    await other.forceReloadProxyConfig();
    assert.equal(await other.resolveProxy(page), `PROXY 127.0.0.1:${proxyPort}`);
    const views = await makeViews(other);
    const tab = openTab(views);
    let challenged = false;
    const onLogin = (_event, contents, _details, auth) => {
        if (contents === tab && auth.isProxy && auth.port === proxyPort) challenged = true;
    };
    app.on('login', onLogin);
    try {
        await tab.loadURL(page).catch(error => assert.match(error.code, /^ERR_(INVALID_AUTH_CREDENTIALS|PROXY_AUTH_REQUESTED)$/));
        assert(challenged, 'the unregistered partition never reached the proxy challenge');
        assert.notEqual(tab.getTitle(), 'remote-a', 'the unregistered partition obtained credentials');
    } finally {
        app.removeListener('login', onLogin);
        views.dispose();
    }
    console.log('PASS the browser proxy refused a challenge from a different Electron partition');
}

async function checkWorkerProxyAuth() {
    const { partition, proxy } = await remoteSession('b');
    const tab = openTab(await makeViews(partition));
    await tab.loadURL(page);
    assert.equal(tab.getTitle(), 'remote-b');
    await execute(tab, 'window.authWorker = new SharedWorker("/shared.js").port');
    const workerFetch = () => execute(tab, `new Promise(resolve => {
        authWorker.onmessage = event => resolve(event.data);
        authWorker.postMessage('/marker?' + crypto.randomUUID());
    })`);
    assert.equal(await workerFetch(), 'remote-b');

    await partition.clearAuthCache();
    let challengedWithoutContents = false;
    const onLogin = (_event, contents, details, challenge) => {
        if (!contents && proxy.authenticate(challenge) && new URL(details.url).pathname === '/marker') {
            challengedWithoutContents = true;
        }
    };
    app.on('login', onLogin);
    try {
        assert.equal(await workerFetch(), 'blocked');
        assert(challengedWithoutContents, 'expected a proxy challenge without a WebContents');
    } finally {
        app.removeListener('login', onLogin);
    }
    console.log('PASS the browser proxy denies a cold worker challenge without a WebContents');

    let answered = false;
    const status = await new Promise((resolve, reject) => {
        const probe = net.request({ url: `${origin}/marker`, session: partition, redirect: 'error' });
        probe.on('login', (challenge, reply) => {
            const credentials = proxy.authenticate(challenge);
            if (!credentials) return reply();
            answered = true;
            reply(credentials.username, credentials.password);
        });
        probe.on('response', response => {
            response.on('error', reject);
            response.on('end', () => resolve(response.statusCode));
            response.resume();
        });
        probe.on('error', reject);
        probe.end();
    });
    assert.equal(status, 200);
    assert(answered, 'the main-process request did not answer the proxy challenge');
    assert.equal(await workerFetch(), 'remote-b');
    console.log('PASS a main-process request in the same session restores proxy access for the existing worker');
}

async function daemonMarker(route) {
    const response = await fetch(`${route.connection.address.url}/marker`, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    return response.text();
}

function insertDnsHint(target, name) {
    const hints = `<meta http-equiv="x-dns-prefetch-control" content="on"><link rel="dns-prefetch" href="//${name}">`;
    return target.executeJavaScript(`document.head.insertAdjacentHTML('beforeend', ${JSON.stringify(hints)})`);
}

async function checkDnsPrefetch(localTab, views) {
    const remoteTab = openTab(views);
    await remoteTab.loadURL(page);
    const netLog = remoteTab.session.netLog;
    const file = path.join(root, 'dns-netlog.json');
    const nonce = randomUUID();
    const ordinary = `ordinary-${nonce}.invalid`;
    const direct = `direct-${nonce}.invalid`;
    const remote = `remote-${nonce}.invalid`;
    const frame = `frame-${nonce}.invalid`;
    const header = `header-${nonce}.invalid`;
    const child = `child-${nonce}.invalid`;
    const frameUrl = `http://remote-a.test:${port}/dns-hint?host=${header}`;
    const childUrl = `http://remote-a.test:${port}/dns-hint?host=${child}`;
    await netLog.startLogging(file);
    try {
        await localTab.session.resolveHost(ordinary, { queryType: 'A', source: 'dns' }).catch(() => undefined);
        await insertDnsHint(localTab, direct);
        await insertDnsHint(remoteTab, remote);
        await execute(remoteTab, `new Promise(resolve => {
            const frame = document.createElement('iframe');
            frame.onload = resolve;
            frame.src = ${JSON.stringify(frameUrl)};
            document.body.append(frame);
        })`);
        const childFrame = remoteTab.mainFrame.frames.find(frame => frame.url === frameUrl);
        assert(childFrame, 'expected the cross-site frame');
        assert.notEqual(childFrame.processId, remoteTab.mainFrame.processId);
        assert.equal(await childFrame.executeJavaScript('document.title'), 'DNS hint fixture');
        await insertDnsHint(childFrame, frame);

        const childLoaded = new Promise(resolve => {
            app.once('web-contents-created', (_event, contents) => {
                contents.once('did-finish-load', () => resolve(contents));
            });
        });
        await remoteTab.executeJavaScript(`(() => {
            const link = document.createElement('a');
            link.href = ${JSON.stringify(childUrl)};
            link.target = '_blank';
            document.body.append(link);
            link.click();
        })()`, true);
        const childTab = await childLoaded;
        assert.equal(childTab.session, remoteTab.session);
        assert.equal(childTab.getTitle(), 'DNS hint fixture');
        assert(views.state().tabs.some(tab => tab.url === childUrl), 'expected a native child tab');
        await new Promise(resolve => setTimeout(resolve, 2500));
    } finally {
        await netLog.stopLogging();
    }
    const log = JSON.parse(readFileSync(file, 'utf8'));
    const query = log.constants.logEventTypes.DNS_TRANSACTION_QUERY;
    const hasQuery = name => log.events.some(event => event.type === query && JSON.stringify(event.params ?? {}).includes(name));
    assert(hasQuery(ordinary), 'the local session did not record an ordinary DNS lookup');
    assert.deepEqual([direct, remote, frame, header, child].filter(hasQuery), [], 'a page caused a Desktop DNS prefetch query');
    console.log('PASS no speculative DNS from local or routed pages, with ordinary Desktop DNS still active');
}

async function checkWebRtcDns(localTab, views) {
    const remoteTab = openTab(views);
    remoteTab.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    await remoteTab.loadURL(page);

    const nonce = randomUUID();
    const localName = `local-turn-${nonce}.invalid`;
    const remoteName = `routed-turn-${nonce}.invalid`;
    const gather = (tab, host) => execute(tab, `(async () => {
        const connection = new RTCPeerConnection({ iceServers: [{
            urls: ${JSON.stringify(`turn:${host}:3478?transport=tcp`)}, username: 'fixture', credential: 'fixture',
        }] });
        try {
            connection.createDataChannel('fixture');
            await connection.setLocalDescription(await connection.createOffer());
            await new Promise(resolve => setTimeout(resolve, 2500));
        } finally {
            connection.close();
        }
    })()`);

    const file = path.join(root, 'turn-dns-netlog.json');
    const netLog = remoteTab.session.netLog;
    await netLog.startLogging(file);
    try {
        await Promise.all([gather(localTab, localName), gather(remoteTab, remoteName)]);
    } finally {
        await netLog.stopLogging();
    }
    const log = JSON.parse(readFileSync(file, 'utf8'));
    const query = log.constants.logEventTypes.DNS_TRANSACTION_QUERY;
    const hasQuery = host => log.events.some(event => event.type === query && JSON.stringify(event.params ?? {}).includes(host));
    assert(hasQuery(localName), 'no Desktop DNS transaction recorded for the WebRTC control');
    assert(!hasQuery(remoteName), 'the routed tab attempted Desktop DNS for WebRTC');
    console.log('PASS no Desktop Chromium DNS transaction logged for the routed TURN fixture hostname');
}

async function run() {
    app.setActivationPolicy('accessory');
    const desktopHits = [];
    const desktop = createHttpServer((req, res) => {
        desktopHits.push(req.url);
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        res.end('<title>desktop</title><link rel="icon" href="data:,">');
    });
    desktop.on('upgrade', (request, socket) => {
        desktopHits.push(request.url);
        socket.destroy();
    });
    await listen(desktop, port);
    console.log(`Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, ${process.platform}/${process.arch}`);

    const local = session.fromPartition('persist:fixture-desktop');
    await local.setProxy({ mode: 'direct' });
    const localTab = openTab(await makeViews(local));
    await localTab.loadURL(page);
    assert.equal(localTab.getTitle(), 'desktop');
    await local.cookies.set({ url: origin, name: 'desktop_profile', value: 'local' });
    const hitsBeforeRemote = desktopHits.length;
    assert(hitsBeforeRemote > 0);
    console.log('PASS desktop tab reaches desktop localhost at the same URL and port');

    if (process.env.CLOWDY_CHECK_BROWSER_WORKER_AUTH === '1') {
        await checkWorkerProxyAuth();
        assert.deepEqual(desktopHits.slice(hitsBeforeRemote), [], 'unexpected requests reached Desktop');
        return;
    }

    const aConfig = path.join(root, 'ssh-a.conf');
    const originalAConfig = `${readFileSync(aConfig, 'utf8')}    ForkAfterAuthentication yes\n`;
    const bConfig = readFileSync(path.join(root, 'ssh-b.conf'), 'utf8');
    writeFileSync(aConfig, originalAConfig);
    await checkRevokedPeer(originalAConfig);
    await checkDiscoveryRetarget(aConfig, originalAConfig, bConfig);

    const aRoute = await remoteSession('a');
    const a = aRoute.partition;
    const aPort = aRoute.proxy.port;
    assert.equal((await proxyRequest(aPort, page)).status, 407);
    console.log('PASS unauthenticated local requests are denied by the browser proxy');
    const auth = aRoute.proxy.authenticate({ isProxy: true, host: '127.0.0.1', port: aPort, scheme: 'basic', realm: 'clowdy-remote' });
    assert(auth);
    const body = await proxyRequest(aPort, `${origin}/echo`, {
        'Proxy-Authorization': `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`,
        'Transfer-Encoding': 'chunked',
    }, 'chunked-request');
    assert.deepEqual(body, { status: 200, body: 'chunked-request' });
    const aViews = await makeViews(a);
    const agent = new BrowserAgent(() => {});
    const action = input => agent.execute({
        type: 'action', actionId: input.type, leaseId: 'fixture-lease',
        runId: 'fixture-run', chatId: 'fixture-chat', spaceId: 'fixture', action: input,
    }, aViews);
    const opened = await action({ type: 'open', url: page, newTab: true });
    const aTab = aViews.agentTab('fixture', opened.tabId, false, false, true).contents;
    assert.equal(aTab.getTitle(), 'remote-a');
    assert.equal(await execute(aTab, 'window.subresourceMarker'), 'remote-a');
    assert.equal(await execute(aTab, "fetch('/proxy-header').then(response => response.text())"), 'false');
    assert.equal(aViews.controlVisible, false);
    assert.equal(aViews.agentVisible(opened.tabId, 'fixture'), false);
    assert.equal(aViews.agentInBackground(opened.tabId, 'fixture'), true);
    // Keep animation frames available to the agent cursor in the off-screen fixture.
    aTab.setBackgroundThrottling(false);
    const observed = await action({ type: 'observe', full: true });
    const button = observed.text.match(/(\d+) button "Fixture button"/);
    assert(button, observed.text);
    await action({ type: 'click', target: { ref: Number(button[1]) } });
    assert.equal(await execute(aTab, 'document.querySelector("button").dataset.clicked'), 'yes');
    console.log('PASS remote A localhost and real BrowserAgent observe/click on the same native tab with the panel hidden');
    await checkProxyCredentialsStayInPartition(aRoute.proxy);

    if (process.env.CLOWDY_CHECK_BROWSER_DNS_PREFETCH === '1') await checkDnsPrefetch(localTab, aViews);

    assert.deepEqual(await a.cookies.get({ url: origin, name: 'desktop_profile' }), []);
    await a.cookies.set({ url: origin, name: 'remote_profile', value: 'a' });
    assert.deepEqual(await local.cookies.get({ url: origin, name: 'remote_profile' }), []);
    assert.equal((await a.cookies.get({ url: origin, name: 'remote_profile' }))[0].value, 'a');
    console.log('PASS same-origin cookies isolated between desktop and remote A');

    const routes = await execute(aTab, `(async () => {
        window.marker = async () => {
            const response = await fetch('/marker', { cache: 'no-store' });
            if (!response.ok) throw new Error('Marker route unavailable');
            return response.text();
        };
        window.fromWorker = (worker, path = '/marker') => new Promise(resolve => {
            worker.onmessage = event => resolve(event.data);
            worker.postMessage(path);
        });
        window.dedicated = new Worker('/dedicated.js');
        window.shared = new SharedWorker('/shared.js').port;
        await navigator.serviceWorker.register('/service.js');
        window.service = (await navigator.serviceWorker.ready).active;
        window.fromService = () => new Promise(resolve => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = event => { port1.close(); resolve(event.data); };
            service.postMessage('/marker', [port2]);
        });
        window.openFixtureSocket = endpoint => new Promise((resolve, reject) => {
            window.socket = new WebSocket(endpoint);
            socket.onopen = () => socket.send('ping');
            socket.onmessage = event => resolve(event.data);
            socket.onerror = () => reject(new Error('WebSocket connect failed'));
            window.socketClosed = new Promise(done => socket.onclose = event => done(event.code));
        });
        return {
            fetch: await marker(),
            dedicated: await fromWorker(dedicated),
            shared: await fromWorker(shared),
            service: await fromService(),
            ws: await openFixtureSocket(${JSON.stringify(`ws://localhost:${port}/socket`)}),
        };
    })()`);
    assert.deepEqual(routes, {
        fetch: 'remote-a', dedicated: 'remote-a', shared: 'remote-a', service: 'remote-a', ws: 'remote-a:ping',
    });
    console.log('PASS page script, fetch, DedicatedWorker, SharedWorker, Service Worker and WebSocket reached A');

    await assert.rejects(lookup('remote-a.test'), { code: 'ENOTFOUND' });
    const namedTab = openTab(aViews);
    await namedTab.loadURL(`http://127.0.0.1:${port}/page`);
    assert.equal(namedTab.getTitle(), 'remote-a');
    await namedTab.loadURL(`http://remote-a.test:${port}/page`);
    assert.equal(namedTab.getTitle(), 'remote-a');
    console.log('PASS host-only name resolves remotely and fails Desktop lookup');

    const fingerprint = new X509Certificate(readFileSync(path.join(root, 'guest/tls.crt'))).fingerprint256;
    a.setCertificateVerifyProc(({ hostname, certificate }, callback) => {
        const leaf = new X509Certificate(certificate.data);
        callback(hostname === 'remote-a.test' && leaf.fingerprint256 === fingerprint ? 0 : -3);
    });
    await namedTab.loadURL(`https://remote-a.test:${tlsPort}/page`);
    assert.equal(namedTab.getTitle(), 'remote-a');
    assert.equal(await execute(namedTab,
        `new Promise((resolve, reject) => {
            const ws = new WebSocket('wss://remote-a.test:${tlsPort}/socket');
            ws.onopen = () => ws.send('secure');
            ws.onmessage = event => { ws.close(); resolve(event.data); };
            ws.onerror = () => reject(new Error('Secure WebSocket failed'));
        })`), 'remote-a:secure');
    console.log('PASS HTTPS and secure WebSocket with a per-session, hostname-scoped fixture certificate pin');

    await assert.rejects(lookup('egress.probe.test'), { code: 'ENOTFOUND' });
    await namedTab.loadURL(`http://egress.probe.test:${port}/`);
    const seen = await execute(namedTab, 'document.body.innerText.trim()');
    assert.equal(seen, process.env.CLO932_PEER_IP);
    console.log(`PASS Docker DNS name reached a separate egress endpoint, which saw the SSH host bridge address ${seen}`);

    const bRoute = await remoteSession('b');
    const b = bRoute.partition;
    const bViews = await makeViews(b);
    const bTab = openTab(bViews);
    assert.deepEqual(await b.cookies.get({ url: origin, name: 'remote_profile' }), []);
    await bTab.loadURL(page);
    assert.equal(bTab.getTitle(), 'remote-b');
    writeFileSync(aConfig, bConfig.replace('Host fixture-b', 'Host fixture-a'));
    execFileSync('ssh', [
        '-F', aConfig, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
        '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${path.join(root, 'known_hosts')}`,
        '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-T', 'fixture-a', 'true',
    ], { timeout: 5000, stdio: 'pipe' });
    assert.equal(await execute(aTab, 'marker()'), 'remote-a');
    assert.deepEqual(await Promise.all([daemonMarker(aRoute), daemonMarker(bRoute)]), ['remote-a', 'remote-b']);
    console.log('PASS both forwards stay with their original peers after the A alias is retargeted to B');

    aRoute.lifetime.abort();
    assert.equal(aRoute.proxy.signal.aborted, true);
    assert.equal((await proxyRequest(aPort, page)).status, 503);
    const failed = await execute(aTab, `(async () => ({
        fetch: await marker().catch(() => 'blocked'),
        dedicated: await fromWorker(dedicated),
        shared: await fromWorker(shared),
        service: await fromService(),
        existingWebSocket: await socketClosed,
        newWebSocket: await openFixtureSocket(${JSON.stringify(`ws://localhost:${port}/socket`)}).catch(() => 'blocked'),
    }))()`);
    assert.deepEqual(failed, {
        fetch: 'blocked', dedicated: 'blocked', shared: 'blocked', service: 'blocked',
        existingWebSocket: 1006, newWebSocket: 'blocked',
    });
    const status = new Promise(resolve => namedTab.once('did-navigate', (_event, _url, code) => resolve(code)));
    await namedTab.loadURL(`${page}?disconnect=1`);
    assert.equal(await status, 503);
    assert.equal(await daemonMarker(aRoute), 'remote-a', 'proxy revocation must not depend on SSH having exited');
    console.log('PASS revoking A closes its WebSocket and denies further requests at the same proxy port');

    const carrierProxy = await aRoute.connection.openBrowserProxy();
    assert(carrierProxy, 'the live connection can issue another proxy after the first consumer leaves');
    writeFileSync(aConfig, originalAConfig);
    const disconnected = once(aRoute.lifecycle, 'reconnecting');
    const reconnected = once(aRoute.lifecycle, 'connected');
    aRoute.disconnectCarrier();
    await disconnected;
    assert.equal(aRoute.connection.openBrowserProxy(), undefined);
    assert.equal((await proxyRequest(carrierProxy.port, page)).status, 503);
    await reconnected;
    const replacement = await aRoute.connection.openBrowserProxy();
    assert(replacement);
    assert.notEqual(replacement.port, carrierProxy.port);
    assert.equal((await proxyRequest(carrierProxy.port, page)).status, 503);
    const secret = replacement.authenticate({ isProxy: true, host: '127.0.0.1', port: replacement.port, scheme: 'basic', realm: 'clowdy-remote' });
    assert(secret);
    assert.deepEqual(await proxyRequest(replacement.port, `${origin}/marker`, {
        'Proxy-Authorization': `Basic ${Buffer.from(`${secret.username}:${secret.password}`).toString('base64')}`,
    }), { status: 200, body: 'remote-a' });
    await carrierProxy.close();
    console.log('PASS a new SSH carrier can route A again while the previous proxy stays revoked');

    const lost = once(aRoute.lifecycle, 'reconnecting');
    execFileSync('docker', ['kill', `${name}-a`], { timeout: 10_000, stdio: 'pipe' });
    await lost;
    assert.equal((await proxyRequest(replacement.port, page)).status, 503);
    await replacement.close();
    await bTab.loadURL(`${page}?other=1`);
    assert.equal(bTab.getTitle(), 'remote-b');
    await assert.rejects(daemonMarker(aRoute), TypeError);
    assert.equal(await daemonMarker(bRoute), 'remote-b');
    assert.deepEqual(desktopHits.slice(hitsBeforeRemote), [], 'unexpected requests reached Desktop');
    console.log('PASS B remains reachable and the desktop listener receives zero remote-fixture requests');

    if (process.env.CLOWDY_CHECK_BROWSER_WEBRTC_DNS === '1') await checkWebRtcDns(localTab, bViews);

    agent.end('fixture-lease');
}

app.whenReady().then(run).finally(() => Promise.all(connections.map(connection => connection.stop()))).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
});
