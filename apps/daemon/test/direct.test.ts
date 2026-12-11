import { afterAll, expect, test } from 'bun:test';

import { loadConfig } from '../src/config';
import { cleanTempDirs, restartHarness, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('retired Direct environment settings do not configure a network listener', () => {
    const config = loadConfig({
        CLOWDY_DIRECT_HOST: '192.0.2.1',
        CLOWDY_DIRECT_PORT: '4321',
        CLOWDY_DIRECT_TOKEN: 'b'.repeat(64),
        CLOWDY_TOKEN: 'local-token',
    });
    expect(config).not.toHaveProperty('direct');
    expect(config.token).toBe('local-token');
    expect(config.port).toBe(0);
});

test('retired Direct settings survive restart inertly and management routes are unavailable', async () => {
    let h = await startHarness();
    const saved = JSON.stringify({ host: '192.0.2.1', port: 4321, digest: 'a'.repeat(64) });
    h.daemon.services.store.db.query("INSERT INTO app_settings (key, value) VALUES ('desktopDirect', ?)").run(saved);
    h.daemon.services.store.db
        .query("INSERT INTO app_settings (key, value) VALUES ('directAccessRevoked:old', 'true')")
        .run();
    await h.stop();
    h = await restartHarness(h);
    try {
        expect(h.daemon.info).not.toHaveProperty('directAddress');
        expect(
            h.daemon.services.store.db.query("SELECT value FROM app_settings WHERE key = 'desktopDirect'").get()
        ).toEqual({ value: saved });
        expect(
            h.daemon.services.store.db
                .query("SELECT value FROM app_settings WHERE key = 'directAccessRevoked:old'")
                .get()
        ).toEqual({ value: 'true' });
        const headers = { authorization: 'Bearer test-token' };
        expect((await fetch(`${h.url}/v1/snapshot`, { headers })).status).toBe(200);
        expect((await fetch(`${h.url}/v1/snapshot`)).status).toBe(401);
        expect((await fetch(`${h.url}/v1/local/direct`, { headers })).status).toBe(404);
        expect((await fetch(`${h.url}/v1/local/direct/enable`, { method: 'POST', headers, body: '{}' })).status).toBe(
            404
        );
        expect((await fetch(`${h.url}/v1/local/direct/rotate`, { method: 'POST', headers })).status).toBe(404);
        expect((await fetch(`${h.url}/v1/local/direct/revoke`, { method: 'POST', headers })).status).toBe(404);
    } finally {
        await h.stop();
    }
});
