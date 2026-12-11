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

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'team-github-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BackendStore(dir);
    cleanup.push(() => store.close());
    const b = store.bootstrap()!;
    const actor = b.client.principal;
    const space = store.createSpace(actor, b.team.id, 'Space');
    const machines = new BackendMachines(store);
    const pair = () =>
        machines.pair({
            code: machines.createPairing(actor).code,
            machineKey: crypto.randomUUID(),
            name: 'Worker',
            platform: 'linux',
            arch: 'x64',
        });
    const worker = pair();
    machines.setSpaceGrant(actor, worker.machine.id, space.id, true);
    let now = 100;
    const github = new BackendGitHub(store, () => now);
    const config = {
        repository: 'Org/Repo',
        installationId: 1,
        repositoryId: 2,
        operations: ['clone', 'push', 'create_pull_request'],
        revision: 0,
    };
    github.bindInstallation(b.admin.principal, 1, b.team.id);
    github.put(actor, space.id, config);
    const authorize = (operation: BackendGitHubOperation = 'push') =>
        github.authorize(actor, space.id, {
            identity: 'team',
            repository: 'org/repo',
            machineId: worker.machine.id,
            operation,
        });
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
    const f = fixture();
    for (const operation of ['clone', 'push', 'create_pull_request'] as const) {
        const lease = f.authorize(operation);
        expect(JSON.stringify(lease)).not.toContain('secret');
        await expect(
            f.github.execute(f.pair().credential.principal, lease.authorization, f.issuer, async () => null)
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
        { ...context, installationId: 1, repositoryId: 2, permissions: { pull_requests: 'write' } },
    ]);
});
test('expiry, grant replacement, membership and machine grant removal prevent execution', async () => {
    for (const revoke of ['expire', 'repository', 'member', 'machine']) {
        const f = fixture();
        const lease = f.authorize();
        if (revoke === 'expire') f.expire();
        if (revoke === 'repository') f.github.put(f.actor, f.space.id, { ...f.config, operations: [], revision: 1 });
        if (revoke === 'member') {
            // The Organization keeps an administrator, so the member leaves after a successor is in place.
            const successor = f.store.createUser(f.b.admin.principal, 'Successor');
            f.store.setMembership(f.b.admin.principal, f.b.team.id, successor.user.id, 'admin');
            f.store.setMembership(f.b.admin.principal, f.b.team.id, f.b.user.id, null);
        }
        if (revoke === 'machine') f.machines.setSpaceGrant(f.actor, f.worker.machine.id, f.space.id, false);
        await expect(
            f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
        ).rejects.toMatchObject({ code: 'forbidden' });
        const context = {
            backendId: f.store.backendId,
            teamId: f.b.team.id,
            spaceId: f.space.id,
            repository: 'org/repo',
        };
        expect(f.requests).toEqual([]);
    }
});
test('revocation while minting prevents callback and provider errors never expose secrets', async () => {
    const f = fixture();
    const issuer: TeamGitHubIssuer = {
        async withToken(_, use) {
            f.github.put(f.actor, f.space.id, { ...f.config, operations: [], revision: 1 });
            return use('secret');
        },
    };
    let ran = false;
    await expect(
        f.github.execute(f.worker.credential.principal, f.authorize().authorization, issuer, async () => {
            ran = true;
        })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(ran).toBe(false);
});
test('HTTP configuration is admin-only and personal selection has no team fallback', async () => {
    const f = fixture();
    const member = f.store.createUser(f.b.admin.principal, 'Other');
    f.store.setMembership(f.b.admin.principal, f.b.team.id, member.user.id, 'member');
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
    expect(await response.json()).toEqual(f.github.get(f.actor, f.space.id));
});

test('team administrators cannot claim another team installation; backend revocation invalidates leases', async () => {
    const f = fixture();
    const other = f.store.createTeam(f.b.admin.principal, 'Other');
    f.github.bindInstallation(f.b.admin.principal, 3, other.id);
    expect(() => f.github.bindInstallation(f.actor, 3, f.b.team.id)).toThrow();
    expect(() => f.github.put(f.actor, f.space.id, { ...f.config, installationId: 3, revision: 1 })).toThrow();
    const lease = f.authorize();
    f.github.bindInstallation(f.b.admin.principal, 1, null);
    await expect(
        f.github.execute(f.worker.credential.principal, lease.authorization, f.issuer, async () => null)
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.requests).toEqual([]);
});

test('issuer failures do not expose provider credentials', async () => {
    const f = fixture();
    const issuer: TeamGitHubIssuer = {
        async withToken() {
            throw new Error('secret');
        },
    };
    const error = await f.github
        .execute(f.worker.credential.principal, f.authorize().authorization, issuer, async () => null)
        .catch(error => error);
    expect(error).toMatchObject({ code: 'forbidden', detail: 'Team GitHub operation failed' });
    expect(String(error)).not.toContain('secret');
});
