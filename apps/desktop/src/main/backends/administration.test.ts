import { createServer } from 'node:http';
import { expect, test } from 'vitest';

import { administrationAvailable } from './administration';

test('probes only the root without credentials and refuses missing assets, redirects and non-HTML', async () => {
    let status = 200;
    let type = 'text/html; charset=utf-8';
    const seen: string[] = [];
    const server = createServer((request, response) => {
        seen.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''}`);
        response.writeHead(status, { 'content-type': type, location: 'http://127.0.0.1:1' });
        response.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const target = { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'secret' };
    try {
        expect(await administrationAvailable(target)).toBe(true);
        for (const code of [404, 403, 302, 503]) {
            status = code;
            expect(await administrationAvailable(target)).toBe(false);
        }
        status = 200;
        type = 'application/json';
        expect(await administrationAvailable(target)).toBe(false);
        expect(seen.every(value => value === 'HEAD / ')).toBe(true);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await expect(administrationAvailable(target)).rejects.toThrow("Can't reach");
});
