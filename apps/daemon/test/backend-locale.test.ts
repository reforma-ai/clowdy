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

test('existing accounts gain a nullable preference and keep a private v27 backup', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-locale-'));
    let store = new BackendStore(directory);
    try {
        const user = store.bootstrap()!.user;
        store.db.exec('ALTER TABLE users DROP COLUMN preferred_locale');
        store.db.exec('ALTER TABLE pending_signups DROP COLUMN preferred_locale');
        store.db.exec('PRAGMA user_version=27');
        store.close();
        store = new BackendStore(directory);
        const backup = store.upgradeBackup!;
        expect(statSync(backup).mode & 0o777).toBe(0o600);
        using earlier = new Database(backup, { readonly: true });
        expect(earlier.query('PRAGMA user_version').get()).toEqual({ user_version: 27 });
        expect(earlier.query('SELECT * FROM users WHERE id=?').get(user.id)).not.toHaveProperty('preferred_locale');
        expect(store.db.query('SELECT preferred_locale FROM users WHERE id=?').get(user.id)).toEqual({
            preferred_locale: null,
        });
        expect(new BackendProfiles(store).update(user.id, { preferredLocale: 'ru' }).preferredLocale).toBe('ru');
        expect(() => new BackendProfiles(store).update(user.id, { preferredLocale: 'invalid' })).toThrow();
        store.close();
        store = new BackendStore(directory);
        expect(new BackendProfiles(store).get(user.id).preferredLocale).toBe('ru');
    } finally {
        store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test('a failed locale migration leaves the v27 schema unchanged', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-locale-rollback-'));
    try {
        const store = new BackendStore(directory);
        try {
            store.db.exec('ALTER TABLE users DROP COLUMN preferred_locale');
            store.db.exec('DROP TABLE pending_signups');
            store.db.exec('PRAGMA user_version=27');
        } finally {
            store.close();
        }
        expect(() => new BackendStore(directory)).toThrow(/no such table/);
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
