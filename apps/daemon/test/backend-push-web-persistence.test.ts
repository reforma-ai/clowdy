import { afterEach, describe, expect, test } from 'bun:test';
import { createECDH } from 'node:crypto';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { migratePostgres } from '../src/backend/postgres/schema';
import { ensureWebPushProvider, vapidConfig } from '../src/backend/push/web';
import { BackendStore } from '../src/backend/store';

const testUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (testUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(testUrl).hostname))
    throw new Error('PostgreSQL Web Push tests require a disposable local database');

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

describe.skipIf(!testUrl)('PostgreSQL Web Push key persistence', () => {
    test('concurrent replicas share one key pair across reopening and temporary configuration overrides', async () => {
        const administrator = new SQL({ url: testUrl!, max: 1 });
        cleanup.push(() => administrator.close());
        const name = `clowdy_web_push_keys_${crypto.randomUUID().replaceAll('-', '')}`;
        await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
        cleanup.push(() => administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`));
        const url = new URL(testUrl!);
        url.pathname = name;
        const migration = new SQL({ url: url.href, bigint: true, max: 1 });
        try {
            await migratePostgres(migration);
        } finally {
            await migration.close();
        }
        const replicas: BackendStore[] = [];
        cleanup.push(async () => {
            await Promise.all(replicas.map(store => store.close()));
        });
        async function openReplica() {
            const database = new PostgresBackendDatabase(url.href);
            try {
                const store = await BackendStore.open(database);
                replicas.push(store);
                return store;
            } catch (error) {
                await database.close();
                throw error;
            }
        }
        await Promise.all(Array.from({ length: 4 }, () => openReplica()));
        const providers = await Promise.all(
            replicas.map(store => ensureWebPushProvider(store, undefined, 'https://push.clowdy.app'))
        );
        const firstKey = providers[0]!.vapidPublicKey;
        expect(new Set(providers.map(provider => provider.vapidPublicKey))).toEqual(new Set([firstKey]));
        const saved = await replicas[0]!.db.read(tx => tx.all('SELECT * FROM web_push_keys'));
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
            id: 1n,
            publicKey: firstKey,
            subject: 'https://push.clowdy.app',
        });
        await Promise.all(replicas.splice(0).map(store => store.close()));

        const reopened = await openReplica();
        expect((await ensureWebPushProvider(reopened)).vapidPublicKey).toBe(firstKey);
        const replacement = createECDH('prime256v1');
        replacement.generateKeys();
        const override = vapidConfig(
            replacement.getPublicKey().toString('base64url'),
            replacement.getPrivateKey().toString('base64url'),
            'mailto:override@example.com'
        );
        expect((await ensureWebPushProvider(reopened, override)).vapidPublicKey).toBe(override.publicKey);
        expect(override.publicKey).not.toBe(firstKey);
        expect(await reopened.db.read(tx => tx.all('SELECT * FROM web_push_keys'))).toEqual(saved);
        expect((await ensureWebPushProvider(reopened)).vapidPublicKey).toBe(firstKey);
    });
});
