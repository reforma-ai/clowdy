const port = Number(process.env.HTTP_PORT ?? '0');
if (!port) throw new Error('HTTP_PORT is required');

let requests = 0;

const server = Bun.serve({
    hostname: '0.0.0.0',
    port,
    fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === '/stats') {
            return Response.json({ requests });
        }
        requests++;
        const peerIp = srv.requestIP(request)?.address ?? 'unknown';
        return new Response(`egress:${peerIp}`, {
            headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' },
        });
    },
});

console.log(`Egress probe listening on 0.0.0.0:${server.port}`);
