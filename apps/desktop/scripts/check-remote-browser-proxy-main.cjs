const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');

const root = process.env.CLOWDY_REMOTE_PROXY_CHECK_DIR;
if (!root) throw new Error('Proxy check needs its isolated directory');
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

async function fixture(name) {
    const credentials = `Basic ${Buffer.from(`${name}:test-secret-${name}`).toString('base64')}`;
    const requests = [];
    let workerChallenged = false;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url);
        requests.push({ path: url.pathname, authenticated: req.headers['proxy-authorization'] === credentials });
        const challengeWorker = url.pathname === '/worker-data' && !workerChallenged;
        if (challengeWorker) workerChallenged = true;
        if (challengeWorker || req.headers['proxy-authorization'] !== credentials) {
            res.writeHead(407, {
                'Proxy-Authenticate': `Basic realm="${url.pathname === '/worker-data' ? 'worker' : 'page'}"`,
            });
            res.end();
            return;
        }
        if (url.pathname === '/worker.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end(
                "onconnect = e => { const p = e.ports[0]; fetch('/worker-data').then(r => r.text()).then(x => p.postMessage(x)).catch(() => p.postMessage('failed')); };"
            );
        } else if (url.pathname === '/worker-data') {
            res.end(name);
        } else {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<title>proxy fixture</title>');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, port: server.address().port, name, requests };
}

app.whenReady()
    .then(async () => {
        const a = await fixture('first');
        const b = await fixture('second');
        const fixtures = [a, b];
        const challenges = [];
        app.on('login', (event, contents, details, auth, callback) => {
            const match = fixtures.find(f => auth.isProxy && auth.host === '127.0.0.1' && auth.port === f.port);
            challenges.push({
                port: auth.port,
                proxy: auth.isProxy,
                realm: auth.realm,
                hasContents: !!contents,
                url: details.url,
            });
            if (!match) return;
            event.preventDefault();
            callback(match.name, `test-secret-${match.name}`);
        });
        const windows = [];
        try {
            await Promise.all(
                fixtures.map(async item => {
                    const partition = session.fromPartition(`persist:proxy-check-${item.name}`);
                    await partition.setProxy({
                        mode: 'fixed_servers',
                        proxyRules: `http=127.0.0.1:${item.port};https=127.0.0.1:${item.port}`,
                        proxyBypassRules: '<-loopback>',
                    });
                    const window = new BrowserWindow({
                        show: false,
                        webPreferences: { session: partition, sandbox: true },
                    });
                    windows.push(window);
                    await window.loadURL('http://127.0.0.1/fixture');
                    const result = await window.webContents.executeJavaScript(
                        "new Promise(resolve => { const worker = new SharedWorker('/worker.js'); worker.port.onmessage = e => resolve(e.data); worker.port.start(); })"
                    );
                    assert.equal(result, item.name);
                    assert(item.requests.some(r => r.path === '/worker-data' && r.authenticated));
                    assert(
                        challenges.some(c => c.port === item.port && c.proxy && c.realm === 'worker' && !c.hasContents)
                    );
                })
            );
            console.log('Worker proxy challenges:', JSON.stringify(challenges));
        } finally {
            for (const window of windows) window.destroy();
            for (const item of fixtures) item.server.closeAllConnections();
            await Promise.all(fixtures.map(item => new Promise(resolve => item.server.close(resolve))));
        }
    })
    .then(
        () => app.exit(0),
        error => {
            console.error(error);
            app.exit(1);
        }
    );
