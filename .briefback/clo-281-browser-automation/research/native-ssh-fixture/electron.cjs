const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID, X509Certificate } = require('node:crypto');
const { lookup } = require('node:dns/promises');
const { readFileSync } = require('node:fs');
const { createServer: createHttpServer, request } = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');

const root = process.env.CLO932_DIR;
assert(root && path.isAbsolute(root));
const { BrowserViews, disableSpeculativeDns, installBrowserPermissions } = require(path.join(root, 'views.cjs'));
const { BrowserAgent } = require(path.join(root, 'agent.cjs'));
const { openSshBrowserProxy } = require(path.join(root, 'proxy.cjs'));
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

async function remoteSession(label) {
    const lifetime = new AbortController();
    const proxy = await openSshBrowserProxy(path.join(root, `socks-${label}`), lifetime.signal);
    const partition = session.fromPartition(`persist:fixture-peer-${label}`);
    app.on('login', (event, contents, _details, auth, callback) => {
        if (contents && contents.session !== partition) return;
        const credentials = proxy.authenticate(auth);
        if (!credentials) return;
        event.preventDefault();
        callback(credentials.username, credentials.password);
    });
    await partition.setProxy({
        mode: 'fixed_servers',
        proxyRules: `127.0.0.1:${proxy.port}`,
        proxyBypassRules: '<-loopback>',
    });
    await partition.forceReloadProxyConfig();
    await partition.closeAllConnections();
    const expected = `PROXY 127.0.0.1:${proxy.port}`;
    assert.deepEqual(await Promise.all([partition.resolveProxy(page), partition.resolveProxy('https://browser-route.invalid/')]), [expected, expected]);
    return { partition, lifetime, proxy };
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

async function daemonMarker(label) {
    const daemonPort = Number(readFileSync(path.join(root, `daemon-${label}`), 'utf8'));
    const response = await fetch(`http://127.0.0.1:${daemonPort}/marker`, { signal: AbortSignal.timeout(3000) });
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
    const observed = await action({ type: 'observe', full: true });
    const button = observed.text.match(/(\d+) button "Fixture button"/);
    assert(button, observed.text);
    await action({ type: 'click', target: { ref: Number(button[1]) } });
    assert.equal(await execute(aTab, 'document.querySelector("button").dataset.clicked'), 'yes');
    console.log('PASS remote A localhost and real BrowserAgent observe/click on the same native tab with the panel hidden');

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

    const { partition: b } = await remoteSession('b');
    const bTab = openTab(await makeViews(b));
    assert.deepEqual(await b.cookies.get({ url: origin, name: 'remote_profile' }), []);
    await bTab.loadURL(page);
    assert.equal(bTab.getTitle(), 'remote-b');
    assert.equal(await execute(aTab, 'marker()'), 'remote-a');
    assert.deepEqual(await Promise.all([daemonMarker('a'), daemonMarker('b')]), ['remote-a', 'remote-b']);
    console.log('PASS both forwards stay with their original peers after the A alias is retargeted to B');

    aRoute.lifetime.abort();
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
    assert.equal(await daemonMarker('a'), 'remote-a', 'proxy revocation must not depend on SSH having exited');
    console.log('PASS revoking A closes its WebSocket and denies further requests at the same proxy port');

    execFileSync('docker', ['kill', `${name}-a`], { timeout: 10_000, stdio: 'pipe' });
    await bTab.loadURL(`${page}?other=1`);
    assert.equal(bTab.getTitle(), 'remote-b');
    await assert.rejects(daemonMarker('a'), TypeError);
    assert.equal(await daemonMarker('b'), 'remote-b');
    assert.deepEqual(desktopHits.slice(hitsBeforeRemote), [], 'unexpected requests reached Desktop');
    console.log('PASS B remains reachable and the desktop listener receives zero remote-fixture requests');

    agent.end('fixture-lease');
}

app.whenReady().then(run).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
});
