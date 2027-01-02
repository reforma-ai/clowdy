import { afterEach, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendGitHub } from '../src/backend/github';
import { GitHubInstallationIssuer } from '../src/backend/githubIssuer';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const HEAD_SHA = '1111111111111111111111111111111111111111';
const MERGE_SHA = '2222222222222222222222222222222222222222';
const SECRET_TOKEN = 'ghs_fixture_installation_secret';

const READINESS_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'read',
    checks: 'read',
    actions: 'read',
} as const;

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

function triagePrNode(overrides: Record<string, unknown> = {}) {
    return {
        number: 12,
        url: 'https://github.com/Acme/App/pull/12',
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat/merge',
        headRefOid: HEAD_SHA,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED',
        author: { login: 'octocat' },
        comments: { nodes: [] },
        reviewThreads: { nodes: [] },
        ...overrides,
    };
}

function checksPrNode(overrides: Record<string, unknown> = {}) {
    return {
        number: 12,
        title: 'Add feature',
        url: 'https://github.com/Acme/App/pull/12',
        state: 'OPEN',
        headRefOid: HEAD_SHA,
        baseRefName: 'main',
        mergedAt: null,
        commits: {
            nodes: [
                {
                    commit: {
                        oid: HEAD_SHA,
                        statusCheckRollup: {
                            state: 'SUCCESS',
                            contexts: {
                                pageInfo: { hasNextPage: false },
                                nodes: [
                                    {
                                        __typename: 'CheckRun',
                                        databaseId: 101,
                                        name: 'test',
                                        status: 'COMPLETED',
                                        conclusion: 'SUCCESS',
                                        startedAt: '2026-01-01T00:00:00Z',
                                        completedAt: '2026-01-01T00:01:00Z',
                                        detailsUrl: 'https://github.com/Acme/App/runs/101',
                                        checkSuite: {
                                            createdAt: '2026-01-01T00:00:00Z',
                                            branch: { name: 'feat/merge' },
                                            workflowRun: {
                                                databaseId: 501,
                                                event: 'pull_request',
                                                workflow: { name: 'CI' },
                                            },
                                        },
                                        steps: { nodes: [] },
                                    },
                                ],
                            },
                        },
                    },
                },
            ],
        },
        mergeCommit: null,
        ...overrides,
    };
}

async function fixture(options?: {
    withIssuer?: boolean;
    operations?: string[];
    onMint?: () => Promise<void> | void;
    mergeReply?: (body: Record<string, unknown>, path: string) => Response;
    graphqlReply?: (body: { query: string; variables: Record<string, unknown> }) => Response;
}) {
    const dir = mkdtempSync(join(tmpdir(), 'team-github-merge-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());

    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    const otherSpace = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Other'));
    const machines = new BackendMachines(store);
    const pairMachine = async () => {
        const pairing = await store.db.write(tx => machines.createPairing(tx, b.client.principal));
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
    const worker = await pairMachine();
    const otherWorker = await pairMachine();
    const tasks = new BackendTasks(store, machines);
    const github = new BackendGitHub(store);

    const folder = await store.db.write(tx =>
        tasks.createFolder(tx, b.client.principal, space.id, {
            name: 'App',
            gitUrl: 'https://github.com/Acme/App.git',
        })
    );
    const otherRepoFolder = await store.db.write(tx =>
        tasks.createFolder(tx, b.client.principal, space.id, {
            name: 'OtherRepo',
            gitUrl: 'https://github.com/Acme/Other.git',
        })
    );
    const gitlabFolder = await store.db.write(tx =>
        tasks.createFolder(tx, b.client.principal, space.id, {
            name: 'GitLab',
            gitUrl: 'https://gitlab.com/Acme/App.git',
        })
    );
    const otherSpaceFolder = await store.db.write(tx =>
        tasks.createFolder(tx, b.client.principal, otherSpace.id, {
            name: 'OtherSpaceApp',
            gitUrl: 'https://github.com/Acme/App.git',
        })
    );

    await store.db.write(tx =>
        tasks.registerMachineChat(tx, worker.credential.principal, space.id, 'chat_owner', {}, {})
    );
    await store.db.write(tx =>
        tasks.registerMachineChat(tx, otherWorker.credential.principal, space.id, 'chat_other_worker', {}, {})
    );
    await store.db.write(tx =>
        tasks.registerMachineChat(tx, worker.credential.principal, otherSpace.id, 'chat_other_space', {}, {})
    );

    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 11, b.team.id));
    if (options?.operations !== undefined) {
        await store.db.write(tx =>
            github.put(tx, b.client.principal, space.id, {
                repository: 'acme/app',
                installationId: 11,
                repositoryId: 22,
                operations: options.operations,
                revision: 0,
            })
        );
    } else {
        await store.db.write(tx =>
            github.put(tx, b.client.principal, space.id, {
                repository: 'acme/app',
                installationId: 11,
                repositoryId: 22,
                operations: ['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request'],
                revision: 0,
            })
        );
    }

    const githubCalls: { method: string; path: string; body?: unknown }[] = [];
    const githubFetch = (async (url, init) => {
        const parsed = new URL(String(url));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        githubCalls.push({ method, path: parsed.pathname, ...(body !== undefined && { body }) });
        expect(parsed.origin).toBe('https://api.github.com');
        // Neither follows one.
        expect(['error', 'manual']).toContain(init?.redirect as string);

        if (method === 'GET' && parsed.pathname === '/app/installations/11') {
            return Response.json({ id: 11, app_id: 7, suspended_at: null });
        }
        if (method === 'POST' && parsed.pathname === '/app/installations/11/access_tokens') {
            const requested = (body as { permissions: Record<string, string> }).permissions;
            expect((body as { repository_ids: number[] }).repository_ids).toEqual([22]);
            await options?.onMint?.();
            return Response.json({
                token: SECRET_TOKEN,
                expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
                repositories: [{ id: 22, full_name: 'Acme/App' }],
                permissions: { ...requested, metadata: 'read' },
            });
        }
        if (method === 'GET' && parsed.pathname === '/repos/acme/app') {
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET_TOKEN}`);
            return Response.json({ id: 22, full_name: 'Acme/App' });
        }
        if (method === 'DELETE' && parsed.pathname === '/installation/token') {
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET_TOKEN}`);
            return new Response(null, { status: 204 });
        }
        if (method === 'POST' && parsed.pathname === '/graphql') {
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET_TOKEN}`);
            const gqlBody = body as { query: string; variables: Record<string, unknown> };
            if (options?.graphqlReply) return options.graphqlReply(gqlBody);
            if (gqlBody.query.includes('statusCheckRollup')) {
                return Response.json({ data: { repository: { pullRequest: checksPrNode() } } });
            }
            return Response.json({ data: { repository: { pullRequest: triagePrNode() } } });
        }
        if (method === 'PUT' && /^\/repos\/acme\/app\/pulls\/\d+\/merge$/.test(parsed.pathname)) {
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET_TOKEN}`);
            if (options?.mergeReply) return options.mergeReply(body as Record<string, unknown>, parsed.pathname);
            return Response.json({ sha: MERGE_SHA, merged: true, message: 'Pull Request successfully merged' });
        }
        throw new Error(`Unexpected GitHub call: ${method} ${parsed.pathname}`);
    }) as typeof fetch;

    const githubIssuer =
        options?.withIssuer === false ? undefined : new GitHubInstallationIssuer(store, '7', pem, githubFetch);

    const server = startBackend(store, { githubIssuer, githubFetch });
    cleanup.push(() => server.stop(true));

    const call = (token: string, path: string, body: unknown, extraHeaders?: Record<string, string>) =>
        fetch(`http://127.0.0.1:${server.port}${path}`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                ...extraHeaders,
            },
            body: JSON.stringify(body),
        });

    const merge = (token: string, body: unknown, spaceId = space.id, extraHeaders?: Record<string, string>) =>
        call(token, `/v1/spaces/${spaceId}/github/merge`, body, extraHeaders);

    const mergeReadiness = (token: string, body: unknown, spaceId = space.id, extraHeaders?: Record<string, string>) =>
        call(token, `/v1/spaces/${spaceId}/github/merge-readiness`, body, extraHeaders);

    const validBody = {
        chatId: 'chat_owner',
        folderId: folder.id,
        repository: 'Acme/App',
        grant: { installationId: 11, repositoryId: 22, revision: 1 },
        number: 12,
        sha: HEAD_SHA,
        method: 'merge' as const,
    };

    const validReadinessBody = {
        chatId: 'chat_owner',
        folderId: folder.id,
        repository: 'Acme/App',
        number: 12,
    };

    return {
        store,
        b,
        space,
        otherSpace,
        machines,
        worker,
        otherWorker,
        tasks,
        github,
        folder,
        otherRepoFolder,
        gitlabFolder,
        otherSpaceFolder,
        githubCalls,
        call,
        merge,
        mergeReadiness,
        validBody,
        validReadinessBody,
    };
}

test('worker merges PR through Team installation lease with contents:write and revokes token', async () => {
    const f = await fixture();

    for (const method of ['merge', 'squash', 'rebase'] as const) {
        f.githubCalls.length = 0;
        const response = await f.merge(f.worker.credential.token, { ...f.validBody, method });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ sha: MERGE_SHA });
        expect(f.githubCalls).toEqual([
            { method: 'GET', path: '/app/installations/11' },
            {
                method: 'POST',
                path: '/app/installations/11/access_tokens',
                body: { repository_ids: [22], permissions: { contents: 'write' } },
            },
            { method: 'GET', path: '/repos/acme/app' },
            {
                method: 'PUT',
                path: '/repos/acme/app/pulls/12/merge',
                body: { sha: HEAD_SHA, merge_method: method },
            },
            { method: 'DELETE', path: '/installation/token' },
        ]);
    }
});

test('endpoint is worker-only and keeps merge_pull_request off generic routes', async () => {
    const f = await fixture();

    // Client and admin credentials cannot call the worker merge endpoint.
    expect((await f.merge(f.b.client.token, f.validBody)).status).toBe(403);
    expect((await f.merge(f.b.admin.token, f.validBody)).status).toBe(403);

    // Browser origin header is rejected for worker credentials.
    expect(
        (await f.merge(f.worker.credential.token, f.validBody, f.space.id, { origin: 'https://cloud.clowdy.app' }))
            .status
    ).toBe(403);

    // Generic authorization and execute routes reject merge_pull_request.
    expect(
        (
            await f.call(f.b.client.token, `/v1/spaces/${f.space.id}/github/authorizations`, {
                identity: 'team',
                machineId: f.worker.machine.id,
                operation: 'merge_pull_request',
                repository: 'acme/app',
            })
        ).status
    ).toBe(400);

    expect(
        (
            await f.call(f.b.client.token, `/v1/spaces/${f.space.id}/github/execute`, {
                identity: 'team',
                machineId: f.worker.machine.id,
                operation: 'merge_pull_request',
                repository: 'acme/app',
                chatId: 'chat_owner',
                folderId: f.folder.id,
            })
        ).status
    ).toBe(400);

    expect(f.githubCalls).toEqual([]);
});

test('validates strict body fields and rejects missing issuer', async () => {
    const noIssuer = await fixture({ withIssuer: false });
    expect((await noIssuer.merge(noIssuer.worker.credential.token, noIssuer.validBody)).status).toBe(403);

    const f = await fixture();
    for (const invalidBody of [
        { ...f.validBody, actorUserId: f.b.user.id },
        { ...f.validBody, bypass: true },
        { ...f.validBody, grant: undefined },
        { ...f.validBody, grant: { installationId: 11, repositoryId: 22 } },
        { ...f.validBody, grant: { installationId: 11, repositoryId: 22, revision: 0 } },
        { ...f.validBody, grant: { installationId: 11, repositoryId: 22, revision: 1, extra: true } },
        { ...f.validBody, number: 0 },
        { ...f.validBody, number: -3 },
        { ...f.validBody, number: 1.5 },
        { ...f.validBody, sha: 'a'.repeat(39) },
        { ...f.validBody, sha: 'a'.repeat(64) },
        { ...f.validBody, sha: 'A'.repeat(40) },
        { ...f.validBody, method: 'fast-forward' },
        { ...f.validBody, repository: 'acme/..' },
        { ...f.validBody, repository: 'https://github.com/acme/app' },
        { chatId: 'chat_owner' },
    ]) {
        expect((await f.merge(f.worker.credential.token, invalidBody)).status).toBe(400);
    }
    expect(f.githubCalls).toEqual([]);
});

test('regular push and PR grants are insufficient without opt-in merge_pull_request grant', async () => {
    const f = await fixture({ operations: ['clone', 'fetch', 'push', 'create_pull_request'] });

    const denied = await f.merge(f.worker.credential.token, f.validBody);
    expect(denied.status).toBe(403);
    expect(f.githubCalls).toEqual([]);

    // Admin adds merge_pull_request via PUT /v1/spaces/:space/github; GET reflects it and merge succeeds.
    const put = await fetch(`http://127.0.0.1:${new URL(denied.url).port}/v1/spaces/${f.space.id}/github`, {
        method: 'PUT',
        headers: {
            authorization: `Bearer ${f.b.client.token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            repository: 'acme/app',
            installationId: 11,
            repositoryId: 22,
            operations: ['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request'],
            revision: 1,
        }),
    });
    expect(put.status).toBe(200);

    const allowed = await f.merge(f.worker.credential.token, {
        ...f.validBody,
        grant: { installationId: 11, repositoryId: 22, revision: 2 },
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ sha: MERGE_SHA });
});

test('merge pins grant installationId, repositoryId, and revision and rejects same-revision replacement before token mint', async () => {
    const f = await fixture();

    // Stale revision fails before token issuance.
    expect(
        (
            await f.merge(f.worker.credential.token, {
                ...f.validBody,
                grant: { installationId: 11, repositoryId: 22, revision: 2 },
            })
        ).status
    ).toBe(409);

    // Same revision (1) with a different installationId or repositoryId fails before token issuance.
    expect(
        (
            await f.merge(f.worker.credential.token, {
                ...f.validBody,
                grant: { installationId: 99, repositoryId: 22, revision: 1 },
            })
        ).status
    ).toBe(409);
    expect(
        (
            await f.merge(f.worker.credential.token, {
                ...f.validBody,
                grant: { installationId: 11, repositoryId: 99, revision: 1 },
            })
        ).status
    ).toBe(409);
    expect(f.githubCalls).toEqual([]);

    // Rebinding to a new installation and recreating the grant resets revision back to 1 with new installationId/repositoryId;
    // the old pinned grant (still revision 1) must be rejected before token mint.
    await f.store.db.write(tx => f.github.bindInstallation(tx, f.b.admin.principal, 11, null));
    await f.store.db.write(tx => f.github.bindInstallation(tx, f.b.admin.principal, 33, f.b.team.id));
    await f.store.db.write(tx =>
        f.github.put(tx, f.b.client.principal, f.space.id, {
            repository: 'acme/app',
            installationId: 33,
            repositoryId: 44,
            operations: ['merge_pull_request'],
            revision: 0,
        })
    );

    const replaced = await f.merge(f.worker.credential.token, f.validBody);
    expect(replaced.status).toBe(409);
    expect(f.githubCalls).toEqual([]);
});

test('enforces registered chat, Space, machine, folder, repository, and derived actor binding', async () => {
    const f = await fixture();

    // Unregistered chat, chat on another worker, and chat in another Space are rejected.
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'missing' })).status).toBe(404);
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'chat_other_worker' })).status).toBe(
        404
    );
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'chat_other_space' })).status).toBe(404);

    // Wrong folder, non-GitHub folder, or mismatched repository are rejected.
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, folderId: 'fld_missing' })).status).toBe(403);
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, folderId: f.otherRepoFolder.id })).status).toBe(
        403
    );
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, folderId: f.gitlabFolder.id })).status).toBe(
        403
    );
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, folderId: f.otherSpaceFolder.id })).status).toBe(
        403
    );
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, repository: 'acme/other' })).status).toBe(403);

    // Shared-machine member chat derives actor from machine_chats registration (not machine owner or headers).
    const member = await f.store.db.write(tx => f.store.createUser(tx, f.b.admin.principal, 'Bob'));
    await f.store.db.write(tx => f.store.setMembership(tx, f.b.admin.principal, f.b.team.id, member.user.id, 'member'));
    await f.store.db.write(tx =>
        f.store.resourceAccess.setAccess(tx, f.b.client.principal, f.b.team.id, 'machine', f.worker.machine.id, {
            mode: 'all',
        })
    );
    await f.store.db.write(tx =>
        f.tasks.registerMachineChat(
            tx,
            f.worker.credential.principal,
            f.space.id,
            'chat_member',
            {},
            { ownerUserId: member.user.id }
        )
    );

    const memberOk = await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'chat_member' });
    expect(memberOk.status).toBe(200);

    // Revoking machine sharing for the team blocks the member's registered chat even though the machine owner still has access.
    await f.store.db.write(tx =>
        f.store.resourceAccess.removeAccess(tx, f.b.client.principal, f.b.team.id, 'machine', f.worker.machine.id)
    );
    const memberDenied = await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'chat_member' });
    expect([403, 404]).toContain(memberDenied.status);

    // Re-share machine, then remove member from organization: member's registered chat is still rejected.
    await f.store.db.write(tx =>
        f.store.resourceAccess.setAccess(tx, f.b.client.principal, f.b.team.id, 'machine', f.worker.machine.id, {
            mode: 'all',
        })
    );
    await f.store.db.write(tx => f.store.setMembership(tx, f.b.admin.principal, f.b.team.id, member.user.id, null));
    expect((await f.merge(f.worker.credential.token, { ...f.validBody, chatId: 'chat_member' })).status).toBe(403);
});

test('revocation while minting token blocks the GitHub PUT and still revokes the token', async () => {
    for (const reason of ['grant', 'installation', 'chat'] as const) {
        let f!: Awaited<ReturnType<typeof fixture>>;
        f = await fixture({
            onMint: async () => {
                if (reason === 'grant') {
                    await f.store.db.write(tx =>
                        f.github.put(tx, f.b.client.principal, f.space.id, {
                            repository: 'acme/app',
                            installationId: 11,
                            repositoryId: 22,
                            operations: ['clone', 'fetch', 'push', 'create_pull_request'],
                            revision: 1,
                        })
                    );
                } else if (reason === 'installation') {
                    await f.store.db.write(tx => f.github.bindInstallation(tx, f.b.admin.principal, 11, null));
                } else {
                    await f.store.db.write(tx => tx.execute('DELETE FROM machine_chats WHERE id=$1', ['chat_owner']));
                }
            },
        });

        const response = await f.merge(f.worker.credential.token, f.validBody);
        expect(response.status).toBe(403);
        expect(f.githubCalls.some(call => call.method === 'PUT')).toBe(false);
        expect(f.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
    }
});

test('GitHub protection and SHA rejections return sanitized errors and revoke the token', async () => {
    for (const [status, expectedStatus, expectedMessage] of [
        [405, 409, 'GitHub refused to merge the pull request'],
        [409, 409, 'Pull request head changed or has merge conflicts'],
        [422, 409, 'GitHub did not accept the pull request merge'],
        [403, 403, 'Team GitHub operation failed'],
        [500, 403, 'Team GitHub operation failed'],
    ] as const) {
        const f = await fixture({
            mergeReply: () => Response.json({ message: `upstream detail ${SECRET_TOKEN}` }, { status }),
        });

        const response = await f.merge(f.worker.credential.token, f.validBody);
        const text = await response.text();
        expect(response.status).toBe(expectedStatus);
        expect(JSON.parse(text)).toMatchObject({ message: expectedMessage });
        expect(text).not.toContain('upstream detail');
        expect(text).not.toContain(SECRET_TOKEN);
        expect(f.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
    }

    // Unconfirmed 200 response (merged: false) is rejected and sanitized.
    const unconfirmed = await fixture({
        mergeReply: () => Response.json({ sha: MERGE_SHA, merged: false, message: SECRET_TOKEN }),
    });
    const bad200 = await unconfirmed.merge(unconfirmed.worker.credential.token, unconfirmed.validBody);
    const bad200Text = await bad200.text();
    expect(bad200.status).toBe(403);
    expect(bad200Text).not.toContain(SECRET_TOKEN);
    expect(unconfirmed.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
});

test('merge-readiness uses distinct read-only installation token without viewer and returns head-bound details and checks', async () => {
    const f = await fixture();
    const response = await f.mergeReadiness(f.worker.credential.token, f.validReadinessBody);

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual({
        details: {
            prAuthor: 'octocat',
            url: 'https://github.com/Acme/App/pull/12',
            number: 12,
            state: 'open',
            base: 'main',
            head: 'feat/merge',
            headCommit: HEAD_SHA,
            mergeable: 'mergeable',
            mergeStateStatus: 'CLEAN',
            reviewDecision: 'approved',
            comments: [],
        },
        checks: {
            state: 'passing',
            passing: 1,
            failing: 0,
            pending: 0,
            skipped: 0,
        },
    });
    expect(JSON.stringify(payload)).not.toContain(SECRET_TOKEN);

    const tokenMint = f.githubCalls.find(c => c.path === '/app/installations/11/access_tokens');
    expect(tokenMint?.body).toEqual({ repository_ids: [22], permissions: READINESS_PERMISSIONS });
    const graphqlCalls = f.githubCalls.filter(c => c.path === '/graphql');
    expect(graphqlCalls).toHaveLength(2);
    expect((graphqlCalls[0]!.body as { query: string }).query).not.toContain('viewer');
    expect((graphqlCalls[1]!.body as { query: string }).query).toContain('commit { oid ...checks }');
    expect(f.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
});

test('merge-readiness omits checks for closed, merged, and draft PRs without querying checks', async () => {
    for (const patch of [
        { state: 'CLOSED', isDraft: false },
        { state: 'MERGED', isDraft: false },
        { state: 'OPEN', isDraft: true },
    ]) {
        const f = await fixture({
            graphqlReply: body => {
                expect(body.query).not.toContain('statusCheckRollup');
                return Response.json({ data: { repository: { pullRequest: triagePrNode(patch) } } });
            },
        });

        const response = await f.mergeReadiness(f.worker.credential.token, f.validReadinessBody);
        expect(response.status).toBe(200);
        const payload = await response.json();
        expect(payload.checks).toBeUndefined();
        expect(payload.details.number).toBe(12);
        expect(f.githubCalls.filter(c => c.path === '/graphql')).toHaveLength(1);
        expect(f.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
    }
});

test('merge-readiness returns unreadable checks as unknown (omitted) instead of none, keeps head bound, and fails closed on details errors', async () => {
    const cases: { name: string; checksResponse: () => Response }[] = [
        {
            name: 'checks GraphQL error with null rollup',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: { nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: null } }] },
                            }),
                        },
                    },
                    errors: [{ type: 'FORBIDDEN', message: `Resource not accessible ${SECRET_TOKEN}` }],
                }),
        },
        {
            name: 'checks HTTP 403',
            checksResponse: () => Response.json({ message: 'Forbidden' }, { status: 403 }),
        },
        {
            name: 'head commit drifted between details and checks',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({ headRefOid: '3'.repeat(40) }),
                        },
                    },
                }),
        },
        {
            name: 'nested commit oid differs from matching headRefOid',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                headRefOid: HEAD_SHA,
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: '3'.repeat(40),
                                                statusCheckRollup: {
                                                    state: 'SUCCESS',
                                                    contexts: {
                                                        pageInfo: { hasNextPage: false },
                                                        nodes: [
                                                            {
                                                                __typename: 'CheckRun',
                                                                databaseId: 101,
                                                                name: 'test',
                                                                status: 'COMPLETED',
                                                                conclusion: 'SUCCESS',
                                                                startedAt: '2026-01-01T00:00:00Z',
                                                                completedAt: '2026-01-01T00:01:00Z',
                                                                detailsUrl: 'https://github.com/Acme/App/runs/101',
                                                                checkSuite: { createdAt: '2026-01-01T00:00:00Z' },
                                                                steps: { nodes: [] },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'missing nested commit oid',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                statusCheckRollup: {
                                                    state: 'SUCCESS',
                                                    contexts: {
                                                        pageInfo: { hasNextPage: false },
                                                        nodes: [
                                                            {
                                                                __typename: 'CheckRun',
                                                                databaseId: 101,
                                                                name: 'test',
                                                                status: 'COMPLETED',
                                                                conclusion: 'SUCCESS',
                                                                startedAt: '2026-01-01T00:00:00Z',
                                                                completedAt: '2026-01-01T00:01:00Z',
                                                                detailsUrl: 'https://github.com/Acme/App/runs/101',
                                                                checkSuite: { createdAt: '2026-01-01T00:00:00Z' },
                                                                steps: { nodes: [] },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'missing rollup state with passing check runs',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: HEAD_SHA,
                                                statusCheckRollup: {
                                                    contexts: {
                                                        pageInfo: { hasNextPage: false },
                                                        nodes: [
                                                            {
                                                                __typename: 'CheckRun',
                                                                databaseId: 101,
                                                                name: 'test',
                                                                status: 'COMPLETED',
                                                                conclusion: 'SUCCESS',
                                                                startedAt: '2026-01-01T00:00:00Z',
                                                                completedAt: '2026-01-01T00:01:00Z',
                                                                detailsUrl: 'https://github.com/Acme/App/runs/101',
                                                                checkSuite: { createdAt: '2026-01-01T00:00:00Z' },
                                                                steps: { nodes: [] },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'unknown rollup state with passing check runs',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: HEAD_SHA,
                                                statusCheckRollup: {
                                                    state: 'UNKNOWN',
                                                    contexts: {
                                                        pageInfo: { hasNextPage: false },
                                                        nodes: [
                                                            {
                                                                __typename: 'CheckRun',
                                                                databaseId: 101,
                                                                name: 'test',
                                                                status: 'COMPLETED',
                                                                conclusion: 'SUCCESS',
                                                                startedAt: '2026-01-01T00:00:00Z',
                                                                completedAt: '2026-01-01T00:01:00Z',
                                                                detailsUrl: 'https://github.com/Acme/App/runs/101',
                                                                checkSuite: { createdAt: '2026-01-01T00:00:00Z' },
                                                                steps: { nodes: [] },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'null context node inside rollup',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: HEAD_SHA,
                                                statusCheckRollup: {
                                                    state: 'SUCCESS',
                                                    contexts: { pageInfo: { hasNextPage: false }, nodes: [null] },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'non-null rollup with empty nodes (hidden status contexts)',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: HEAD_SHA,
                                                statusCheckRollup: {
                                                    state: 'FAILURE',
                                                    contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
        {
            name: 'failing rollup state hidden behind passing check runs',
            checksResponse: () =>
                Response.json({
                    data: {
                        repository: {
                            pullRequest: checksPrNode({
                                commits: {
                                    nodes: [
                                        {
                                            commit: {
                                                oid: HEAD_SHA,
                                                statusCheckRollup: {
                                                    state: 'FAILURE',
                                                    contexts: {
                                                        pageInfo: { hasNextPage: false },
                                                        nodes: [
                                                            {
                                                                __typename: 'CheckRun',
                                                                databaseId: 101,
                                                                name: 'test',
                                                                status: 'COMPLETED',
                                                                conclusion: 'SUCCESS',
                                                                startedAt: '2026-01-01T00:00:00Z',
                                                                completedAt: '2026-01-01T00:01:00Z',
                                                                detailsUrl: 'https://github.com/Acme/App/runs/101',
                                                                checkSuite: { createdAt: '2026-01-01T00:00:00Z' },
                                                                steps: { nodes: [] },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            }),
                        },
                    },
                }),
        },
    ];

    for (const testCase of cases) {
        const f = await fixture({
            graphqlReply: body =>
                body.query.includes('statusCheckRollup')
                    ? testCase.checksResponse()
                    : Response.json({ data: { repository: { pullRequest: triagePrNode() } } }),
        });

        const response = await f.mergeReadiness(f.worker.credential.token, f.validReadinessBody);
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain(SECRET_TOKEN);
        const payload = JSON.parse(text);
        expect(payload.details.headCommit).toBe(HEAD_SHA);
        expect(payload.checks).toBeUndefined();
        expect(f.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
    }

    // Genuine empty rollup with zero GraphQL errors still returns state: 'none'.
    const emptyRollup = await fixture({
        graphqlReply: body =>
            body.query.includes('statusCheckRollup')
                ? Response.json({
                      data: {
                          repository: {
                              pullRequest: checksPrNode({
                                  commits: { nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: null } }] },
                              }),
                          },
                      },
                  })
                : Response.json({ data: { repository: { pullRequest: triagePrNode() } } }),
    });
    const emptyResp = await emptyRollup.mergeReadiness(
        emptyRollup.worker.credential.token,
        emptyRollup.validReadinessBody
    );
    expect(emptyResp.status).toBe(200);
    expect((await emptyResp.json()).checks).toEqual({
        state: 'none',
        passing: 0,
        failing: 0,
        pending: 0,
        skipped: 0,
    });

    // GraphQL errors on the PR details query fail closed without leaking upstream text or tokens.
    const detailsError = await fixture({
        graphqlReply: () =>
            Response.json({
                data: { repository: { pullRequest: triagePrNode() } },
                errors: [{ type: 'FORBIDDEN', message: `details error ${SECRET_TOKEN}` }],
            }),
    });
    const failed = await detailsError.mergeReadiness(
        detailsError.worker.credential.token,
        detailsError.validReadinessBody
    );
    const failedText = await failed.text();
    expect(failed.status).toBe(403);
    expect(failedText).not.toContain('details error');
    expect(failedText).not.toContain(SECRET_TOKEN);
    expect(detailsError.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
});

test('merge-readiness enforces worker credential, strict schema, explicit merge grant, target binding, and revocation', async () => {
    // Missing explicit merge_pull_request grant is denied with zero tokens minted.
    const withoutMergeGrant = await fixture({ operations: ['clone', 'fetch', 'push', 'create_pull_request'] });
    expect(
        (
            await withoutMergeGrant.mergeReadiness(
                withoutMergeGrant.worker.credential.token,
                withoutMergeGrant.validReadinessBody
            )
        ).status
    ).toBe(403);
    expect(withoutMergeGrant.githubCalls).toEqual([]);

    const f = await fixture();

    // Client, admin, and browser origin are refused.
    expect((await f.mergeReadiness(f.b.client.token, f.validReadinessBody)).status).toBe(403);
    expect((await f.mergeReadiness(f.b.admin.token, f.validReadinessBody)).status).toBe(403);
    expect(
        (
            await f.mergeReadiness(f.worker.credential.token, f.validReadinessBody, f.space.id, {
                origin: 'https://cloud.clowdy.app',
            })
        ).status
    ).toBe(403);

    // Strict schema rejects extra or invalid fields (no arbitrary GraphQL or actor spoofing).
    for (const badBody of [
        { ...f.validReadinessBody, query: '{ viewer { login } }' },
        { ...f.validReadinessBody, actorUserId: f.b.user.id },
        { ...f.validReadinessBody, sha: HEAD_SHA },
        { ...f.validReadinessBody, number: 0 },
        { ...f.validReadinessBody, repository: 'acme/..' },
    ]) {
        expect((await f.mergeReadiness(f.worker.credential.token, badBody)).status).toBe(400);
    }

    // Wrong chat/machine/space/folder/repository are refused.
    expect(
        (await f.mergeReadiness(f.worker.credential.token, { ...f.validReadinessBody, chatId: 'missing' })).status
    ).toBe(404);
    expect(
        (await f.mergeReadiness(f.worker.credential.token, { ...f.validReadinessBody, chatId: 'chat_other_worker' }))
            .status
    ).toBe(404);
    expect(
        (await f.mergeReadiness(f.worker.credential.token, { ...f.validReadinessBody, folderId: f.otherRepoFolder.id }))
            .status
    ).toBe(403);
    expect(f.githubCalls).toEqual([]);

    // Mid-flight grant revocation prevents GraphQL queries and still revokes the installation token.
    let revoked!: Awaited<ReturnType<typeof fixture>>;
    revoked = await fixture({
        onMint: async () => {
            await revoked.store.db.write(tx =>
                revoked.github.put(tx, revoked.b.client.principal, revoked.space.id, {
                    repository: 'acme/app',
                    installationId: 11,
                    repositoryId: 22,
                    operations: ['clone', 'fetch', 'push', 'create_pull_request'],
                    revision: 1,
                })
            );
        },
    });
    expect((await revoked.mergeReadiness(revoked.worker.credential.token, revoked.validReadinessBody)).status).toBe(
        403
    );
    expect(revoked.githubCalls.some(c => c.path === '/graphql')).toBe(false);
    expect(revoked.githubCalls.at(-1)).toEqual({ method: 'DELETE', path: '/installation/token' });
});
