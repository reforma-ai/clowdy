const { randomUUID } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const { protocol, protocolHeader, health, power } = require('/probe/daemon-protocol.json');
const marker = process.env.MARKER;
const port = Number(process.env.HTTP_PORT);
const info = { pid: process.pid, port, token: randomUUID(), protocol, startedAt: Date.now() };

const workerFetch = `async path => {
    const response = await fetch(path, { cache: 'no-store' });
    if (!response.ok) throw new Error('Marker route unavailable');
    return response.text();
}`;
const scripts = {
    '/subresource.js': `window.subresourceMarker = ${JSON.stringify(marker)};`,
    '/dedicated.js': `onmessage = async e => postMessage(await (${workerFetch})(e.data).catch(() => 'blocked'))`,
    '/shared.js': `onconnect = ({ ports: [port] }) => {
        port.onmessage = async e => port.postMessage(await (${workerFetch})(e.data).catch(() => 'blocked'));
    }`,
    '/service.js': `
        self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
        self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('message', event => event.waitUntil(
            (${workerFetch})(event.data).catch(() => 'blocked').then(value => event.ports[0].postMessage(value))
        ));
    `,
};

function fetch(request, server) {
    const { pathname, searchParams } = new URL(request.url);
    if (marker === 'egress') return new Response(server.requestIP(request)?.address);
    if (pathname === health) return Response.json({ ...info, token: undefined, ok: true, version: 'fixture' });
    if (pathname === power) {
        const authorized = request.headers.get('authorization') === `Bearer ${info.token}` &&
            request.headers.get(protocolHeader) === String(protocol);
        return new Response(null, { status: authorized ? 200 : 401 });
    }
    if (pathname === '/socket' && server.upgrade(request)) return;
    if (pathname === '/proxy-header') return new Response(String(request.headers.has('proxy-authorization')));
    if (pathname === '/echo') return request.text().then(body => new Response(body));
    const headers = { 'cache-control': 'no-store', 'content-type': 'text/plain' };
    if (pathname === '/dns-hint') {
        const host = searchParams.get('host');
        if (!/^(header|child)-[0-9a-f-]+\.invalid$/.test(host ?? '')) return new Response(null, { status: 400 });
        return new Response('<!doctype html><title>DNS hint fixture</title>', {
            headers: { ...headers, 'content-type': 'text/html', link: `<https://${host}>; rel=dns-prefetch` },
        });
    }
    if (Object.hasOwn(scripts, pathname)) {
        return new Response(scripts[pathname], { headers: { ...headers, 'content-type': 'application/javascript' } });
    }
    if (pathname === '/page') {
        return new Response(
            `<!doctype html><title>${marker}</title><link rel="icon" href="data:,"><script src="/subresource.js"></script><button onclick="this.dataset.clicked = 'yes'">Fixture button</button>`,
            { headers: { ...headers, 'content-type': 'text/html' } }
        );
    }
    return new Response(marker, { headers });
}

const websocket = { message(ws, value) { ws.send(`${marker}:${value}`); } };
Bun.serve({ hostname: marker === 'egress' ? '0.0.0.0' : '127.0.0.1', port, fetch, websocket });
if (marker !== 'egress') {
    mkdirSync('/tmp/clowdy-fixture-daemon', { recursive: true });
    writeFileSync('/tmp/clowdy-fixture-daemon/daemon.json', JSON.stringify(info));
}
if (marker === 'remote-a') {
    Bun.serve({
        hostname: '127.0.0.1',
        port: Number(process.env.TLS_PORT),
        tls: { key: Bun.file('/probe/tls.key'), cert: Bun.file('/probe/tls.crt') },
        fetch,
        websocket,
    });
}
