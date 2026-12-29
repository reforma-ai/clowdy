import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { MAX_SPACE_ICON_BYTES } from '../src/backend/store/spaceIcons';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-organization-icons-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    const api = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>
    ) => {
        const init: RequestInit = {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                ...(body !== undefined && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}),
                ...headers,
            },
        };
        if (body !== undefined) {
            init.body = body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body);
        }
        return await fetch(`${origin}/v1/${path}`, init);
    };

    const loginBrowser = async (userId: string, loginName: string) => {
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, userId)),
            loginName,
            'synthetic password 123'
        );
        const res = await fetch(`${origin}/auth/login`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ login: loginName, password: 'synthetic password 123' }),
        });
        const session = (await res.json()) as { apiToken: string; proof: string; csrf: string };
        return {
            apiToken: session.apiToken,
            headers: {
                origin,
                cookie: res.headers.get('set-cookie')!.split(';')[0]!,
                'x-clowdy-proof': session.proof,
                'x-clowdy-csrf': session.csrf,
            },
        };
    };

    return { store, local, origin, api, loginBrowser };
}

const iconBytes = new Uint8Array([0, 255, 128, 65]);

async function organizationFixture() {
    const f = await fixture();
    const team = await f.store.db.write(tx => f.store.createClientOrganization(tx, f.local.user.id, 'Team'));
    const member = await f.store.db.write(tx => f.store.createUser(tx, f.local.admin.principal, 'Member'));
    await f.store.db.write(tx =>
        f.store.setMembership(tx, f.local.admin.principal, team.id, member.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [],
        })
    );
    return { ...f, team, member };
}

test.each([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/svg+xml',
    'image/x-icon',
    'image/vnd.microsoft.icon',
])('organization icon %s is stored losslessly and delivered safely to selected-space members', async mediaType => {
    const { store, local, team, member, api } = await organizationFixture();
    const upload = await api(local.client.token, 'PUT', `organizations/${team.id}/icon`, iconBytes, {
        'content-type': mediaType.toUpperCase() + '; charset=utf-8',
    });
    expect(upload.status).toBe(200);
    const result = (await upload.json()) as { iconUpdatedAt: number };
    expect(result.iconUpdatedAt).toBeGreaterThan(0);
    const read = await api(member.credential.token, 'GET', `organizations/${team.id}/icon`);
    expect(read.status).toBe(200);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(iconBytes);
    expect({
        type: read.headers.get('content-type'),
        nosniff: read.headers.get('x-content-type-options'),
        csp: read.headers.get('content-security-policy'),
        cache: read.headers.get('cache-control'),
    }).toEqual({
        type: mediaType === 'image/vnd.microsoft.icon' ? 'image/x-icon' : mediaType,
        nosniff: 'nosniff',
        csp: "default-src 'none'; sandbox",
        cache: 'no-store',
    });
    expect(await store.db.read(tx => store.teams(tx, member.credential.principal))).toContainEqual({
        id: team.id,
        name: 'Team',
        role: 'member',
        iconUpdatedAt: result.iconUpdatedAt,
    });
    const organizations = (await (await api(local.client.token, 'GET', 'organizations')).json()) as unknown[];
    expect(organizations).toContainEqual({ ...team, role: 'admin', iconUpdatedAt: result.iconUpdatedAt });
});

test('backend administrators can replace and clear organization icons, and clears are idempotent', async () => {
    const { local, team, api } = await organizationFixture();
    expect((await api(local.client.token, 'GET', `organizations/${team.id}/icon`)).status).toBe(404);
    expect(
        (
            await api(local.admin.token, 'PUT', `organizations/${team.id}/icon`, iconBytes, {
                'content-type': 'image/png',
            })
        ).status
    ).toBe(200);
    const replacement = await api(local.admin.token, 'PUT', `organizations/${team.id}/icon`, new Uint8Array([1, 2]), {
        'content-type': 'image/gif',
    });
    expect(replacement.status).toBe(200);
    const read = await api(local.admin.token, 'GET', `organizations/${team.id}/icon`);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    expect(read.headers.get('content-type')).toBe('image/gif');
    const cleared = await api(local.admin.token, 'DELETE', `organizations/${team.id}/icon`);
    expect(await cleared.json()).toEqual({ ok: true });
    expect((await api(local.admin.token, 'DELETE', `organizations/${team.id}/icon`)).status).toBe(200);
    expect((await api(local.client.token, 'GET', `organizations/${team.id}/icon`)).status).toBe(404);
    expect(await (await api(local.client.token, 'GET', 'organizations')).json()).toContainEqual({
        ...team,
        role: 'admin',
    });
});

test.each([
    { size: 0, mediaType: 'image/png', status: 400, code: 'invalid' },
    { size: 4, mediaType: 'text/html', status: 400, code: 'invalid' },
    { size: MAX_SPACE_ICON_BYTES, mediaType: 'image/png', status: 200, code: undefined },
    { size: MAX_SPACE_ICON_BYTES + 1, mediaType: 'image/png', status: 413, code: 'too_large' },
])('organization upload validates $size bytes of $mediaType', async ({ size, mediaType, status, code }) => {
    const { local, team, api } = await organizationFixture();
    const response = await api(local.client.token, 'PUT', `organizations/${team.id}/icon`, new Uint8Array(size), {
        'content-type': mediaType,
        'content-length': String(size),
    });
    expect(response.status).toBe(status);
    if (code) expect(await response.json()).toMatchObject({ error: code });
});

test.each(['PUT', 'DELETE', 'PATCH'])('members cannot %s organization metadata', async method => {
    const { local, team, member, api } = await organizationFixture();
    const response = await api(
        member.credential.token,
        method,
        `organizations/${team.id}${method === 'PATCH' ? '' : '/icon'}`,
        method === 'PUT' ? iconBytes : method === 'PATCH' ? { name: 'Forbidden' } : undefined,
        { 'content-type': method === 'PUT' ? 'image/png' : 'application/json' }
    );
    expect(response.status).toBe(403);
    expect(await (await api(local.client.token, 'GET', 'organizations')).json()).toContainEqual({
        ...team,
        role: 'admin',
    });
});

test('icon reads hide nonexistent organizations and organizations outside active membership', async () => {
    const { store, local, team, member, api } = await organizationFixture();
    await api(local.client.token, 'PUT', `organizations/${team.id}/icon`, iconBytes, { 'content-type': 'image/png' });
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, team.id, member.user.id, null));
    expect((await api(member.credential.token, 'GET', `organizations/${team.id}/icon`)).status).toBe(404);
    expect((await api(member.credential.token, 'GET', 'organizations/missing/icon')).status).toBe(404);
    expect((await api(local.admin.token, 'GET', 'organizations/missing/icon')).status).toBe(404);
    await expect(
        store.db.read(tx => store.organizationIcon(tx, { ...local.admin.principal, backendId: 'foreign' }, team.id))
    ).rejects.toMatchObject({ code: 'not_found' });
});

test('disabled organization administrators cannot read icons, upload, clear, or rename', async () => {
    const { store, local, team, api } = await organizationFixture();
    const other = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Other admin'));
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, team.id, other.user.id, 'admin'));
    await store.db.write(tx => store.setUserDisabled(tx, local.admin.principal, other.user.id, true));
    await expect(
        store.db.read(tx => store.organizationIcon(tx, other.credential.principal, team.id))
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
        store.db.write(tx =>
            store.setOrganizationIcon(tx, other.credential.principal, team.id, {
                bytes: iconBytes,
                mediaType: 'image/png',
            })
        )
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
        store.db.write(tx => store.clearOrganizationIcon(tx, other.credential.principal, team.id))
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
        store.db.write(tx => store.renameOrganization(tx, other.credential.principal, team.id, 'Denied'))
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect((await api(other.credential.token, 'GET', `organizations/${team.id}/icon`)).status).toBe(401);
});

test.each(['client', 'admin'])('Personal organizations refuse upload, clear, and rename for %s', async kind => {
    const { store, local, api } = await fixture();
    const teamId = await store.db.write(tx => store.ensurePersonalOrganization(tx, local.user.id));
    const token = kind === 'client' ? local.client.token : local.admin.token;
    expect(
        (await api(token, 'PUT', `organizations/${teamId}/icon`, iconBytes, { 'content-type': 'image/png' })).status
    ).toBe(409);
    expect((await api(token, 'DELETE', `organizations/${teamId}/icon`)).status).toBe(409);
    expect((await api(token, 'PATCH', `organizations/${teamId}`, { name: 'New name' })).status).toBe(409);
    expect((await api(token, 'GET', `organizations/${teamId}/icon`)).status).toBe(404);
});

test.each(['client', 'admin'])(
    '%s renames return enriched organization metadata and audit the previous name',
    async kind => {
        const { store, local, team, api } = await organizationFixture();
        const uploaded = (await (
            await api(local.client.token, 'PUT', `organizations/${team.id}/icon`, iconBytes, {
                'content-type': 'image/png',
            })
        ).json()) as { iconUpdatedAt: number };
        const response = await api(
            kind === 'client' ? local.client.token : local.admin.token,
            'PATCH',
            `organizations/${team.id}`,
            { name: '  Renamed Team  ' }
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            id: team.id,
            name: 'Renamed Team',
            shortId: team.shortId,
            iconUpdatedAt: uploaded.iconUpdatedAt,
            ...(kind === 'client' && { role: 'admin' }),
        });
        const audit = await store.db.read(tx => store.auditEvents(tx, local.admin.principal, { teamId: team.id }));
        expect(audit.events).toContainEqual(
            expect.objectContaining({
                action: 'organization.renamed',
                teamId: team.id,
                detail: { name: 'Renamed Team', previous: 'Team' },
            })
        );
    }
);

test.each([{ name: '' }, { name: '   ' }, { name: 123 }, { name: 'Valid', extra: true }, { name: 'a'.repeat(201) }])(
    'rename rejects invalid input %j without changing the organization',
    async body => {
        const { local, team, api } = await organizationFixture();
        expect((await api(local.client.token, 'PATCH', `organizations/${team.id}`, body)).status).toBe(400);
        expect(await (await api(local.client.token, 'GET', 'organizations')).json()).toContainEqual({
            ...team,
            role: 'admin',
        });
    }
);

test('browser session rename shares authorization, validation, metadata and Personal guards', async () => {
    const { store, local, team, member, api, origin, loginBrowser } = await organizationFixture();
    const browser = await loginBrowser(local.user.id, 'orgadmin');
    const update = (headers: Record<string, string>, body: unknown) =>
        fetch(`${origin}/auth/organizations/update`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    const response = await update(browser.headers, { teamId: team.id, name: 'Browser Team' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...team, name: 'Browser Team', role: 'admin' });
    const memberBrowser = await loginBrowser(member.user.id, 'orgmember');
    expect((await update(memberBrowser.headers, { teamId: team.id, name: 'Denied' })).status).toBe(403);
    const personalId = await store.db.write(tx => store.ensurePersonalOrganization(tx, local.user.id));
    expect((await update(browser.headers, { teamId: personalId, name: 'Denied' })).status).toBe(409);
    expect((await update(browser.headers, { teamId: team.id, name: '' })).status).toBe(400);
    expect((await update(browser.headers, { teamId: team.id, name: 123 })).status).toBe(400);
    expect(
        (await update({ ...browser.headers, 'x-clowdy-csrf': 'invalid' }, { teamId: team.id, name: 'Denied' })).status
    ).toBe(403);
    expect(await (await api(browser.apiToken, 'GET', 'organizations')).json()).toContainEqual({
        ...team,
        name: 'Browser Team',
        role: 'admin',
    });
});
