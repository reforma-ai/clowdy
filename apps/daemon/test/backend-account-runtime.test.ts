import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { BackendAuth } from '../src/backend/auth';
import { BackendAuthHttp } from '../src/backend/authHttp';
import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendInvitations } from '../src/backend/invitations';
import { migratePostgres } from '../src/backend/postgres/schema';
import { BackendSocialAuth } from '../src/backend/social';
import { GITHUB_ENDPOINTS } from '../src/backend/socialProviders';
import { BackendStore } from '../src/backend/store';

import type { BackendBootstrap } from '../src/backend/store';

const url = process.env.CLOWDY_TEST_POSTGRES_URL;
if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('Scratch PostgreSQL must use loopback');
for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !url)(`account runtime ${dialect}`, () => {
        let store: BackendStore;
        let boot: BackendBootstrap;
        let directory: string;
        let adminSql: SQL;
        let databaseName: string;
        beforeEach(async () => {
            directory = mkdtempSync(join(tmpdir(), 'clowdy-store-runtime-'));
            if (dialect === 'sqlite') store = await BackendStore.openSqlite(directory);
            else {
                adminSql = new SQL(url!);
                databaseName = `runtime_${crypto.randomUUID().replaceAll('-', '')}`;
                await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
                const destination = new URL(url!);
                destination.pathname = databaseName;
                const migration = new SQL(destination.href, { bigint: true, max: 1 });
                await migratePostgres(migration);
                await migration.close();
                store = await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory });
            }
            boot = (await store.db.write(tx => store.bootstrap(tx)))!;
        });
        afterEach(async () => {
            await store?.close();
            if (databaseName) await adminSql.unsafe(`DROP DATABASE "${databaseName}"`);
            await adminSql?.close();
            rmSync(directory, { recursive: true, force: true });
        });
        test('password setup and session revocation preserve origin and one-time authorization', async () => {
            const auth = new BackendAuth(store);
            const token = await store.db.write(tx => auth.setupLink(tx, boot.admin.principal, boot.user.id));
            await auth.setup(token, 'account-user', 'synthetic password');
            await expect(auth.setup(token, 'account-user', 'synthetic password')).rejects.toMatchObject({
                code: 'unauthorized',
            });
            const session = await auth.login('account-user', 'synthetic password', 'http://localhost');
            expect(
                (await store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://localhost'))).userId
            ).toBe(boot.user.id);
            await expect(
                store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://elsewhere'))
            ).rejects.toMatchObject({ code: 'unauthorized' });
            await store.db.write(tx => auth.revokeAll(tx, boot.user.id));
            await expect(
                store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://localhost'))
            ).rejects.toMatchObject({ code: 'unauthorized' });
        });
        test('concurrent invitation registration has one winner and cannot be reused', async () => {
            const invites = new BackendInvitations(store);
            const invitation = await store.db.write(tx =>
                invites.issue(tx, boot.client.principal, { teamId: boot.team.id, role: 'member', spaceAccess: 'all' })
            );
            const results = await Promise.allSettled([
                invites.register(invitation.token, 'One', 'first-user', 'synthetic password'),
                invites.register(invitation.token, 'Two', 'second-user', 'synthetic password'),
            ]);
            expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
            await expect(
                invites.register(invitation.token, 'Three', 'third-user', 'synthetic password')
            ).rejects.toMatchObject({ code: 'conflict' });
            expect(await store.db.read(tx => store.users(tx, boot.client.principal, boot.team.id))).toHaveLength(2);
        });
        test('invitations lose authority when their issuing administrator is demoted', async () => {
            const invites = new BackendInvitations(store);
            const issuer = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Issuer'));
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, issuer.user.id, 'admin')
            );
            const invitation = await store.db.write(tx =>
                invites.issue(tx, issuer.credential.principal, {
                    teamId: boot.team.id,
                    role: 'member',
                    spaceAccess: 'all',
                })
            );
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, issuer.user.id, 'member')
            );
            const recipient = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Recipient'));
            await expect(
                store.db.write(tx => invites.accept(tx, recipient.user.id, invitation.token))
            ).rejects.toMatchObject({ code: 'conflict' });
            expect(await store.db.read(tx => store.access.membership(tx, boot.team.id, recipient.user.id))).toBeNull();
        });
        test('a social handoff can be used once and only by the original browser', async () => {
            const origin = 'http://localhost';
            const social = new BackendSocialAuth(
                new BackendAuth(store),
                {
                    mode: 'public',
                    registration: true,
                    publicOrigin: origin,
                    social: { github: { clientId: 'fixture', clientSecret: 'fixture-secret' } },
                },
                {
                    fetch: async input => {
                        if (input === GITHUB_ENDPOINTS.token)
                            return Response.json({ access_token: 'fixture', scope: 'user:email' });
                        if (input === GITHUB_ENDPOINTS.user) return Response.json({ id: 123, name: 'Social user' });
                        if (input === GITHUB_ENDPOINTS.emails)
                            return Response.json([{ email: 'social@example.com', primary: true, verified: true }]);
                        throw new Error('Unexpected provider request');
                    },
                }
            );
            const started = await store.db.write(tx =>
                social.start(tx, origin, { provider: 'github', intent: 'sign-in' })
            );
            const query = new URLSearchParams({
                state: new URL(started.url).searchParams.get('state')!,
                code: 'fixture-code',
            });
            const callback = new URL(await social.callback(origin, 'github', query, started.binder));
            const handoff = new URLSearchParams(callback.hash.slice(1)).get('social')!;
            expect(new URL(await social.callback(origin, 'github', query, started.binder)).hash).toContain(
                'social-error=expired'
            );
            await expect(social.exchange(origin, handoff, 'wrong-browser')).rejects.toMatchObject({ code: 'conflict' });
            const session = await social.exchange(origin, handoff, started.binder);
            expect((await store.db.read(tx => social.signIn(tx, session.userId))).identities).toEqual([
                {
                    provider: 'github',
                    email: 'social@example.com',
                    linkedAt: expect.any(Number),
                    lastUsedAt: expect.any(Number),
                },
            ]);
            await expect(social.exchange(origin, handoff, started.binder)).rejects.toMatchObject({ code: 'conflict' });
        });
        test('HTTP desktop code failures commit and cancel the authorization', async () => {
            const auth = new BackendAuth(store);
            const http = new BackendAuthHttp(auth);
            const origin = 'http://localhost';
            const session = await store.db.write(tx => auth.openSession(tx, boot.user.id, origin));
            const cookieName = `clowdy_${(await import('../src/backend/crypto')).digest(store.backendId + origin).slice(0, 24)}`;
            const started = await store.db.write(tx => auth.start(tx, 'a'.repeat(32)));
            for (let i = 0; i < 5; i++) {
                await expect(
                    http.respond(
                        new Request(`${origin}/auth/desktop/authorize`, {
                            method: 'POST',
                            headers: {
                                host: 'localhost',
                                origin,
                                'content-type': 'application/json',
                                cookie: `${cookieName}=${session.token}`,
                                'x-clowdy-proof': session.proof,
                                'x-clowdy-csrf': session.csrf,
                            },
                            body: JSON.stringify({
                                id: started.id,
                                state: started.state,
                                consent: true,
                                code: 'WRONG',
                            }),
                        })
                    )
                ).rejects.toMatchObject({ code: 'conflict' });
            }
            await expect(
                store.db.write(tx => auth.poll(tx, started.id, started.pollSecret, started.state))
            ).rejects.toMatchObject({ code: 'unauthorized' });
        });
    });
}
