import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageDescriptorSchema, translateMessage } from '@clowdy/protocol';

import { explicitLocale, headerLocale } from '../src/backend/locale';
import { renderLetterHtml } from '../src/backend/mailLetter';
import { BackendProfiles } from '../src/backend/profiles';
import { BackendStore } from '../src/backend/store';

test('locale input rejects unsupported choices and skips invalid language ranges', () => {
    expect(explicitLocale(undefined)).toBeUndefined();
    expect(() => explicitLocale('de')).toThrow();
    expect(() => explicitLocale(null)).toThrow();
    expect(headerLocale('de, ru-RU;q=0.8, es;q=0.9')).toBe('es');
    expect(headerLocale('ru;q=0, es;q=garbage, xx, en;q=2')).toBeUndefined();
});
test('mail rendering carries locale per call without changing another message', () => {
    const letter = { subject: 'Clowdy', headline: 'Clowdy', lead: 'Clowdy', note: '' };
    expect(renderLetterHtml(letter, 'https://example.test', 'ru')).toContain('Войти');
    expect(renderLetterHtml(letter, 'https://example.test', 'es')).toContain('Iniciar sesión');
    expect(renderLetterHtml(letter, 'https://example.test', 'en')).toContain('>Sign in</a>');
});
test('descriptors accept primitive values and preserve unknown-key fallback', () => {
    expect(
        messageDescriptorSchema.safeParse({ key: 'daemon_key', values: { count: 2, active: true, value: null } })
            .success
    ).toBe(true);
    expect(messageDescriptorSchema.safeParse({ key: 'daemon_key', values: { nested: {} } }).success).toBe(false);
    expect(translateMessage('English', { key: 'future' }, () => undefined)).toBe('English');
});

test('existing accounts gain a nullable preference and keep a private v27 backup', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-locale-'));
    let store = await BackendStore.openSqlite(directory);
    try {
        const user = (await store.db.write(tx => store.bootstrap(tx)))!.user;
        let raw = new Database(join(directory, 'backend.sqlite'));
        raw.exec('ALTER TABLE users DROP COLUMN preferred_locale');
        raw.exec('ALTER TABLE pending_signups DROP COLUMN preferred_locale');
        raw.exec(`
            DROP TABLE client_trust_requests;
            DROP TABLE client_trust;
            DROP TABLE client_trust_anchors;
            DROP TABLE session_metadata;
            PRAGMA user_version=27;
        `);
        raw.close();
        await store.close();
        store = await BackendStore.openSqlite(directory);
        const backup = store.upgradeBackup!;
        expect(statSync(backup).mode & 0o777).toBe(0o600);
        using earlier = new Database(backup, { readonly: true });
        expect(earlier.query('PRAGMA user_version').get()).toEqual({ user_version: 27 });
        expect(earlier.query('SELECT * FROM users WHERE id=?').get(user.id)).not.toHaveProperty('preferred_locale');
        using migrated = new Database(join(directory, 'backend.sqlite'), { readonly: true });
        expect(migrated.query('SELECT preferred_locale FROM users WHERE id=?').get(user.id)).toEqual({
            preferred_locale: null,
        });
        expect(
            (await store.db.write(tx => new BackendProfiles(store).update(tx, user.id, { preferredLocale: 'ru' })))
                .preferredLocale
        ).toBe('ru');
        await expect(
            store.db.write(tx => new BackendProfiles(store).update(tx, user.id, { preferredLocale: 'invalid' }))
        ).rejects.toThrow();
        await store.close();
        store = await BackendStore.openSqlite(directory);
        expect((await store.db.read(tx => new BackendProfiles(store).get(tx, user.id))).preferredLocale).toBe('ru');
    } finally {
        await store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test('a failed locale migration leaves the v27 schema unchanged', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-locale-rollback-'));
    try {
        const store = await BackendStore.openSqlite(directory);
        const raw = new Database(join(directory, 'backend.sqlite'));
        try {
            raw.exec('ALTER TABLE users DROP COLUMN preferred_locale');
            raw.exec('DROP TABLE pending_signups');
            raw.exec('PRAGMA user_version=27');
        } finally {
            raw.close();
            await store.close();
        }
        await expect(BackendStore.openSqlite(directory)).rejects.toThrow(/no such table/);
        using unchanged = new Database(join(directory, 'backend.sqlite'), { readonly: true });
        expect(unchanged.query('PRAGMA user_version').get()).toEqual({ user_version: 27 });
        expect(
            unchanged.query("SELECT name FROM pragma_table_info('users') WHERE name='preferred_locale'").get()
        ).toBeNull();
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('provider refusal keeps raw diagnostic only in fallback text', async () => {
    const { failedRead, failedReadMessage } = await import('../src/providers/acp-options');
    const { RpcError, RpcTimeout } = await import('../src/providers/appserver');
    const error = new RpcError('synthetic provider diagnostic');
    expect(failedRead(error, 'Agent')).toContain('synthetic provider diagnostic');
    expect(failedReadMessage(error, 'Agent')).toBeUndefined();
    expect(failedReadMessage(new RpcTimeout(), 'Agent')).toEqual({
        key: 'daemon_provider_timeout',
        values: { name: 'Agent' },
    });
});

test('nested backend errors retain fallback, structured message and existing details', async () => {
    const { BackendTaskClient } = await import('../src/backend/client');
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () =>
            Response.json(
                {
                    ok: false,
                    error: {
                        code: 'conflict',
                        message: 'Original English context',
                        details: { reason: 'synthetic' },
                        messageDescriptor: { key: 'daemon_test', values: { count: 1 } },
                    },
                },
                { status: 409 }
            ),
    });
    try {
        const client = new BackendTaskClient({
            projectId: 'synthetic',
            spaceId: 'synthetic',
            token: 'synthetic',
            url: `http://127.0.0.1:${server.port}`,
        });
        try {
            await client.request('GET', '/test');
            throw new Error('Expected refusal');
        } catch (error) {
            expect(error).toMatchObject({
                code: 'conflict',
                message: 'Original English context',
                details: { reason: 'synthetic' },
                messageDescriptor: { key: 'daemon_test', values: { count: 1 } },
            });
        }
    } finally {
        server.stop(true);
    }
});
