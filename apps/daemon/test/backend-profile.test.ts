import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const db of rawDatabases.values()) db.close();
    rawDatabases.clear();
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-browser-admin-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const request = (path: string, headers: Record<string, string>, body?: object) =>
        fetch(origin + path, {
            method: body ? 'POST' : 'GET',
            headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
    const login = async (userId: string, login: string) => {
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, userId)),
            login,
            'synthetic password 123'
        );
        const response = await request('/auth/login', {}, { login, password: 'synthetic password 123' });
        const session = (await response.json()) as { proof: string; csrf: string };
        return {
            cookie: response.headers.get('set-cookie')!.split(';')[0]!,
            'x-clowdy-proof': session.proof,
            'x-clowdy-csrf': session.csrf,
        };
    };
    return { store, local, request, login };
}

test('profile requires proof and CSRF, persists own name and avatar, and never shares email', async () => {
    const { store, local, request, login } = await await fixture();
    const headers = await login(local.user.id, 'profile');
    expect((await request('/auth/profile', {})).status).toBe(401);
    expect((await request('/auth/profile', headers)).status).toBe(200);
    expect((await request('/auth/profile', { ...headers, 'x-clowdy-csrf': '' }, { name: 'Changed' })).status).toBe(403);
    const updated = await request('/auth/profile', headers, { name: ' Changed ', avatar: { kind: 'gaze' } });
    expect(await updated.json()).toEqual({ id: local.user.id, name: 'Changed', email: null, avatar: { kind: 'gaze' } });
    for (const body of [
        { name: '' },
        { userId: 'other' },
        { avatar: { kind: 'gravatar' } },
        { avatar: { kind: 'upload', dataUrl: 'https://example.com/a.png' } },
        { avatar: { kind: 'upload', dataUrl: 'data:image/png;base64,AAAA' } },
        { avatar: { kind: 'upload', dataUrl: 'data:image/svg+xml;base64,AAAA' } },
    ]) {
        expect((await request('/auth/profile', headers, body)).status).toBe(400);
    }
    rawDb(store).run('INSERT INTO account_emails VALUES (?,?,?)', [local.user.id, 'profile@example.test', Date.now()]);
    const gravatar = await request('/auth/profile', headers, { avatar: { kind: 'gravatar' } });
    expect((await gravatar.json()).avatar.url).toMatch(/^https:\/\/gravatar.com\/avatar\/[a-f0-9]{64}\?d=404$/);
    const directory = await (await request('/auth/directory', headers)).json();
    expect(directory.account.avatar.kind).toBe('gravatar');
    const members = await (await request(`/auth/members?teamId=${local.team.id}`, headers)).json();
    expect(members.users[0].avatar.kind).toBe('gravatar');
    expect(JSON.stringify(members)).not.toContain('profile@example.test');
    const outsider = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Outside'));
    const outsiderHeaders = await login(outsider.user.id, 'outside');
    expect((await request(`/auth/members?teamId=${local.team.id}`, outsiderHeaders)).status).toBe(403);
    expect(
        (
            await request('/auth/profile', headers, {
                avatar: { kind: 'upload', dataUrl: 'data:image/png;base64,' + 'A'.repeat(90_000) },
            })
        ).status
    ).toBe(400);
});

const rawDatabases = new Map<BackendStore, Database>();
function rawDb(store: BackendStore): Database {
    let db = rawDatabases.get(store);
    if (!db) {
        db = new Database(join(store.directory, 'backend.sqlite'));
        db.exec('PRAGMA foreign_keys=ON');
        rawDatabases.set(store, db);
    }
    return db;
}
