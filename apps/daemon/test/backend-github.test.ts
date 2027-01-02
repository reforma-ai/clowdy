import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendGitHubOperation } from '@clowdy/protocol';
import type { TeamGitHubIssuer } from '../src/backend/github';

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'team-github-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const actor = b.client.principal;
    const space = await store.db.write(tx => store.createSpace(tx, actor, b.team.id, 'Space'));
    const machines = new BackendMachines(store);
    const pair = async () => {
        const pairing = await store.db.write(tx => machines.createPairing(tx, actor));
        return store.db.write(tx =>
            machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Worker',
                platform: 'linux',
                arch: 'x64',
            })
        );
    };
    const worker = await pair();
    let now = 100;
    const github = new BackendGitHub(store, () => now);
    const config = {
        repository: 'Org/Repo',
        installationId: 1,
        repositoryId: 2,
        operations: ['clone', 'push', 'create_pull_request'],
        revision: 0,
    };
    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
    await store.db.write(tx => github.put(tx, actor, space.id, config));
    const authorize = async (operation: BackendGitHubOperation = 'push') =>
        await store.db.write(tx =>
            github.authorize(tx, actor, space.id, {
                identity: 'team',
                repository: 'org/repo',
                machineId: worker.machine.id,
                operation,
            })
        );
    const requests: unknown[] = [];
    const issuer: TeamGitHubIssuer = {
        async withToken(request, use) {
            requests.push(request);
            return use('secret');
        },
    };
    return {
        store,
        b,
        actor,
        space,
        machines,
        worker,
        pair,
        github,
        config,
        authorize,
        issuer,
        requests,
        expire: () => {
            now += 60_000;
        },
    };
}
test('operation is bound to worker, repository and least privilege; authorization is consumed once', async () => {
    const f = await fixture();
    for (const operation of ['clone', 'push', 'create_pull_request'] as const) {
        const lease = await f.authorize(operation);
        expect(JSON.stringify(lease)).not.toContain('secret');
        await expect(
            f.github.execute((await f.pair()).credential.principal, lease.authorization, f.issuer, async () => null)
        ).rejects.toMatchObject({ code: 'forbidden' });
        expect(
            await f.github.execute(
                f.worker.credential.principal,
                lease.authorization,
                f.issuer,
                async (token, context) => ({ token, context })
            )
        ).toEqual({ token: 'secret', context: { repository: 'org/repo', operation } });
        await expect(
            f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
        ).rejects.toMatchObject({ code: 'forbidden' });
    }
    const context = { backendId: f.store.backendId, teamId: f.b.team.id, spaceId: f.space.id, repository: 'org/repo' };
    expect(f.requests).toEqual([
        { ...context, installationId: 1, repositoryId: 2, permissions: { contents: 'read' } },
        { ...context, installationId: 1, repositoryId: 2, permissions: { contents: 'write' } },
        { ...context, installationId: 1, repositoryId: 2, permissions: { contents: 'read', pull_requests: 'write' } },
    ]);
});
test('expiry, grant replacement, membership and machine revocation prevent execution', async () => {
    for (const revoke of ['expire', 'repository', 'member', 'machine']) {
        const f = await fixture();
        const lease = await f.authorize();
        if (revoke === 'expire') f.expire();
        if (revoke === 'repository')
            await f.store.db.write(tx =>
                f.github.put(tx, f.actor, f.space.id, { ...f.config, operations: [], revision: 1 })
            );
        if (revoke === 'member') {
            // The Organization keeps an administrator, so the member leaves after a successor is in place.
            const successor = await f.store.db.write(tx => f.store.createUser(tx, f.b.admin.principal, 'Successor'));
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.b.admin.principal, f.b.team.id, successor.user.id, 'admin')
            );
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.b.admin.principal, f.b.team.id, f.b.user.id, null)
            );
        }
        if (revoke === 'machine') await f.store.db.write(tx => f.machines.revoke(tx, f.actor, f.worker.machine.id));
        await expect(
            f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
        ).rejects.toMatchObject({ code: revoke === 'machine' ? 'not_found' : 'forbidden' });
        expect(f.requests).toEqual([]);
    }
});
test('revocation while minting prevents callback and provider errors never expose secrets', async () => {
    const f = await fixture();
    const issuer: TeamGitHubIssuer = {
        async withToken(_, use) {
            await f.store.db.write(tx =>
                f.github.put(tx, f.actor, f.space.id, { ...f.config, operations: [], revision: 1 })
            );
            return use('secret');
        },
    };
    let ran = false;
    await expect(
        f.github.execute(f.worker.credential.principal, (await f.authorize()).authorization, issuer, async () => {
            ran = true;
        })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(ran).toBe(false);
});
test('HTTP configuration is admin-only and personal selection has no team fallback', async () => {
    const f = await fixture();
    const member = await f.store.db.write(tx => f.store.createUser(tx, f.b.admin.principal, 'Other'));
    await f.store.db.write(tx => f.store.setMembership(tx, f.b.admin.principal, f.b.team.id, member.user.id, 'member'));
    const server = startBackend(f.store);
    cleanup.push(() => server.stop(true));
    const call = (token: string, method: string, suffix: string, body?: unknown) =>
        fetch(`http://127.0.0.1:${server.port}/v1/spaces/${f.space.id}/github${suffix}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    expect((await call(member.credential.token, 'PUT', '', { ...f.config, revision: 1 })).status).toBe(403);
    expect(
        (
            await call(f.b.client.token, 'POST', '/authorizations', {
                identity: 'personal',
                repository: 'org/repo',
                operation: 'push',
                machineId: f.worker.machine.id,
            })
        ).status
    ).toBe(400);
    expect(
        (
            await call(member.credential.token, 'POST', '/authorizations', {
                identity: 'team',
                repository: 'org/repo',
                operation: 'push',
                machineId: f.worker.machine.id,
            })
        ).status
    ).toBe(404);
    const response = await call(f.b.client.token, 'GET', '');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(await f.store.db.read(tx => f.github.get(tx, f.actor, f.space.id)));
});

test('team administrators cannot claim another team installation; backend revocation invalidates leases', async () => {
    const f = await fixture();
    const other = await f.store.db.write(tx => f.store.createTeam(tx, f.b.admin.principal, 'Other'));
    await f.store.db.write(tx => f.github.bindInstallation(tx, f.b.admin.principal, 3, other.id));
    await expect(f.store.db.write(tx => f.github.bindInstallation(tx, f.actor, 3, f.b.team.id))).rejects.toThrow();
    await expect(
        f.store.db.write(tx => f.github.put(tx, f.actor, f.space.id, { ...f.config, installationId: 3, revision: 1 }))
    ).rejects.toThrow();
    const lease = await f.authorize();
    await f.store.db.write(tx => f.github.bindInstallation(tx, f.b.admin.principal, 1, null));
    await expect(
        f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.requests).toEqual([]);
});

test('issuer failures do not expose provider credentials', async () => {
    const f = await fixture();
    const issuer: TeamGitHubIssuer = {
        async withToken() {
            throw new Error('secret');
        },
    };
    const error = await f.github
        .execute(f.worker.credential.principal, (await f.authorize()).authorization, issuer, async () => null)
        .catch(error => error);
    expect(error).toMatchObject({ code: 'forbidden', detail: 'Team GitHub operation failed' });
    expect(String(error)).not.toContain('secret');
});

test('merge_pull_request requires opt-in grant, stays off public authorizer, and mints contents write once', async () => {
    const f = await fixture();

    // Regular clone/push/create_pull_request grant is insufficient for merge_pull_request.
    await expect(
        f.store.db.write(tx =>
            f.github.authorizePullRequestMerge(tx, f.actor, f.space.id, f.worker.machine.id, 'org/repo')
        )
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Opt in merge_pull_request on the repository grant.
    const updated = await f.store.db.write(tx =>
        f.github.put(tx, f.actor, f.space.id, {
            ...f.config,
            operations: ['clone', 'push', 'create_pull_request', 'merge_pull_request'],
            revision: 1,
        })
    );
    expect(updated.operations).toContain('merge_pull_request');

    // Public authorizer refuses merge_pull_request even when granted.
    await expect(f.authorize('merge_pull_request')).rejects.toMatchObject({ code: 'invalid' });

    // Internal merge authorizer rejects mismatched pinned grant fields before minting a lease.
    for (const mismatch of [
        { installationId: 99, repositoryId: 2, revision: 2 },
        { installationId: 1, repositoryId: 99, revision: 2 },
        { installationId: 1, repositoryId: 2, revision: 1 },
    ]) {
        await expect(
            f.store.db.write(tx =>
                f.github.authorizePullRequestMerge(tx, f.actor, f.space.id, f.worker.machine.id, 'Org/Repo', mismatch)
            )
        ).rejects.toMatchObject({ code: 'conflict' });
    }

    // Internal merge authorizer mints a single-use contents:write lease bound to worker and repo.
    const lease = await f.store.db.write(tx =>
        f.github.authorizePullRequestMerge(tx, f.actor, f.space.id, f.worker.machine.id, 'Org/Repo', {
            installationId: 1,
            repositoryId: 2,
            revision: 2,
        })
    );
    expect(lease.operation).toBe('merge_pull_request');
    expect(lease.repository).toBe('org/repo');

    await expect(
        f.github.execute((await f.pair()).credential.principal, lease.authorization, f.issuer, async () => null)
    ).rejects.toMatchObject({ code: 'forbidden' });

    expect(
        await f.github.execute(
            f.worker.credential.principal,
            lease.authorization,
            f.issuer,
            async (token, context) => ({
                token,
                context,
            })
        )
    ).toEqual({ token: 'secret', context: { repository: 'org/repo', operation: 'merge_pull_request' } });

    await expect(
        f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
    ).rejects.toMatchObject({ code: 'forbidden' });

    expect(f.requests).toEqual([
        {
            backendId: f.store.backendId,
            teamId: f.b.team.id,
            spaceId: f.space.id,
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            permissions: { contents: 'write' },
        },
    ]);
});

test('read_merge_readiness requires opt-in merge_pull_request grant and mints read-only permissions once', async () => {
    const f = await fixture();

    // Regular clone/push/create_pull_request grant is insufficient for merge readiness.
    await expect(
        f.store.db.write(tx =>
            f.github.authorizePullRequestMergeReadiness(tx, f.actor, f.space.id, f.worker.machine.id, 'org/repo')
        )
    ).rejects.toMatchObject({ code: 'forbidden' });

    await f.store.db.write(tx =>
        f.github.put(tx, f.actor, f.space.id, {
            ...f.config,
            operations: ['clone', 'push', 'create_pull_request', 'merge_pull_request'],
            revision: 1,
        })
    );

    // Public authorizer refuses internal read_merge_readiness.
    await expect(f.authorize('read_merge_readiness' as unknown as BackendGitHubOperation)).rejects.toMatchObject({
        code: 'invalid',
    });

    const lease = await f.store.db.write(tx =>
        f.github.authorizePullRequestMergeReadiness(tx, f.actor, f.space.id, f.worker.machine.id, 'Org/Repo')
    );
    expect(lease.operation).toBe('read_merge_readiness');

    expect(
        await f.github.execute(
            f.worker.credential.principal,
            lease.authorization,
            f.issuer,
            async (token, context) => ({
                token,
                context,
            })
        )
    ).toEqual({ token: 'secret', context: { repository: 'org/repo', operation: 'read_merge_readiness' } });

    await expect(
        f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
    ).rejects.toMatchObject({ code: 'forbidden' });

    expect(f.requests).toEqual([
        {
            backendId: f.store.backendId,
            teamId: f.b.team.id,
            spaceId: f.space.id,
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            permissions: {
                contents: 'read',
                pull_requests: 'read',
                checks: 'read',
                actions: 'read',
            },
        },
    ]);
});
