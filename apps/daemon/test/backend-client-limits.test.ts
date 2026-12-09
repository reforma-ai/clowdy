import { expect, test } from 'bun:test';

import { BackendTaskClient, MAX_BACKEND_RESPONSE_BYTES } from '../src/backend/client';

test('backend task client refuses redirects without following them', async () => {
    let followed = false;
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(request) {
            if (new URL(request.url).pathname === '/destination') {
                followed = true;
                return Response.json({});
            }
            return new Response(null, { status: 302, headers: { location: '/destination' } });
        },
    });
    try {
        const client = new BackendTaskClient({
            projectId: 'p',
            spaceId: 's',
            token: 'test',
            url: `http://127.0.0.1:${server.port}`,
        });
        await expect(client.request('GET', '/tasks')).rejects.toMatchObject({ code: 'unavailable' });
        expect(followed).toBe(false);
    } finally {
        server.stop(true);
    }
});

test('backend task client caps a streamed response without content length', async () => {
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch() {
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(MAX_BACKEND_RESPONSE_BYTES + 1));
                        controller.close();
                    },
                })
            );
        },
    });
    try {
        const client = new BackendTaskClient({
            projectId: 'p',
            spaceId: 's',
            token: 'test',
            url: `http://127.0.0.1:${server.port}`,
        });
        await expect(client.request('GET', '/tasks')).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
        server.stop(true);
    }
});
