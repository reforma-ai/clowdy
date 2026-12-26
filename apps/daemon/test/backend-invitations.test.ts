import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendInvitations } from '../src/backend/invitations';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-invitations-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    const raw = new Database(join(dir, 'backend.sqlite'));
    cleanup.push(() => raw.close());
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const owner = local.client.principal;
    const other = await store.db.write(tx => store.createTeam(tx, local.admin.principal, 'Other', local.user.id));
    const space = await store.db.write(tx => store.createSpace(tx, owner, local.team.id, 'Allowed'));
    const hidden = await store.db.write(tx => store.createSpace(tx, owner, local.team.id, 'Hidden'));
    return {
        store,
        raw,
        local,
        owner,
        other,
        space,
        hidden,
        invites: new BackendInvitations(store),
        auth: new BackendAuth(store),
    };
}
test('one backend account accepts scoped invitations to multiple Organizations and removal preserves unrelated access', async () => {
    const { store, local, owner, other, space, hidden, invites } = await fixture();
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Member'));
    const first = await store.db.write(tx =>
        invites.issue(tx, owner, {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [space.id],
        })
    );
    await store.db.write(tx => invites.accept(tx, member.user.id, first.token));
    const second = await store.db.write(tx =>
        invites.issue(tx, owner, { teamId: other.id, role: 'member', spaceAccess: 'all' })
    );
    await store.db.write(tx => invites.accept(tx, member.user.id, second.token));
    const later = await store.db.write(tx => store.createSpace(tx, owner, other.id, 'Future'));
    expect((await store.db.write(tx => store.spaces(tx, member.credential.principal))).map(s => s.id).sort()).toEqual(
        [space.id, later.id].sort()
    );
    expect(await store.db.write(tx => store.access.canUseSpace(tx, hidden.id, member.user.id))).toBe(false);
    await store.db.write(tx => store.setMembership(tx, owner, local.team.id, member.user.id, null));
    expect((await store.db.write(tx => store.spaces(tx, member.credential.principal))).map(s => s.id)).toEqual([
        later.id,
    ]);
    expect((await store.db.write(tx => store.authenticate(tx, member.credential.token))).kind).toBe('client');
    expect((await store.db.write(tx => invites.list(tx, owner, local.team.id)))[0]).toMatchObject({
        state: 'accepted',
        acceptedUserId: member.user.id,
    });
    expect(JSON.stringify(await store.db.write(tx => invites.list(tx, owner, local.team.id)))).not.toContain(
        first.token
    );
});
test('invitation-only registration races have one winner and reuse cannot create another account', async () => {
    const { store, local, owner, invites, auth } = await fixture();
    const invite = await store.db.write(tx =>
        invites.issue(tx, owner, { teamId: local.team.id, role: 'member', spaceAccess: 'all' })
    );
    const results = await Promise.allSettled([
        invites.register(invite.token, 'One', 'one', 'synthetic password 123'),
        invites.register(invite.token, 'Two', 'two', 'synthetic password 123'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await store.db.write(tx => store.users(tx, owner, local.team.id))).toHaveLength(2);
    const login = results[0]!.status === 'fulfilled' ? 'one' : 'two';
    const session = await auth.login(login, 'synthetic password 123', 'http://localhost:1234');
    expect(await store.db.write(tx => store.access.isMember(tx, local.team.id, session.userId))).toBe(true);
    await expect(store.db.write(tx => invites.accept(tx, session.userId, invite.token))).rejects.toThrow();
    await expect(invites.register('invalid', 'Three', 'three', 'synthetic password 123')).rejects.toThrow();
});
test('expiry revocation Organization authority and existing membership protect account scope', async () => {
    const { store, local, owner, other, space, invites } = await fixture();
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Member'));
    const input = { teamId: local.team.id, role: 'member' as const, spaceAccess: 'all' as const };
    const revoked = await store.db.write(tx => invites.issue(tx, owner, input));
    await expect(store.db.write(tx => invites.revoke(tx, owner, other.id, revoked.id))).rejects.toThrow();
    await store.db.write(tx => invites.revoke(tx, owner, local.team.id, revoked.id));
    await expect(store.db.write(tx => invites.accept(tx, member.user.id, revoked.token))).rejects.toThrow();
    const expired = await store.db.write(tx => invites.issue(tx, owner, { ...input, expiresIn: 60000 }));
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now + 61000);
    try {
        await expect(store.db.write(tx => invites.inspect(tx, expired.token))).rejects.toThrow();
        await expect(store.db.write(tx => invites.accept(tx, member.user.id, expired.token))).rejects.toThrow();
        expect(
            (await store.db.write(tx => invites.list(tx, owner, local.team.id))).find(i => i.id === expired.id)?.state
        ).toBe('expired');
    } finally {
        clock.mockRestore();
    }
    await expect(store.db.write(tx => invites.issue(tx, member.credential.principal, input))).rejects.toThrow();
    await expect(store.db.write(tx => invites.list(tx, member.credential.principal, local.team.id))).rejects.toThrow();
    await expect(
        store.db.write(tx =>
            invites.issue(tx, owner, { ...input, teamId: other.id, spaceAccess: 'selected', spaceIds: [space.id] })
        )
    ).rejects.toThrow();
    const duplicate = await store.db.write(tx => invites.issue(tx, owner, { ...input, role: 'admin' }));
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, 'member'));
    await expect(store.db.write(tx => invites.accept(tx, member.user.id, duplicate.token))).rejects.toThrow();
    expect((await store.db.write(tx => store.access.membership(tx, local.team.id, member.user.id)))?.role).toBe(
        'member'
    );
    expect(
        (await store.db.write(tx => store.auditEvents(tx, owner, { teamId: local.team.id }))).events.map(e => e.action)
    ).toContain('invitation.expired');
});

test('browser invitation management retains proof CSRF and same-origin boundaries', async () => {
    const { store, local, auth, invites, owner, other, space, hidden } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'owner',
        'synthetic password 123'
    );
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(origin + path, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
    const login = await post('/auth/login', { login: 'owner', password: 'synthetic password 123' });
    const session = (await login.json()) as { proof: string; csrf: string };
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { cookie, 'x-clowdy-proof': session.proof, 'x-clowdy-csrf': session.csrf };

    const person = async (login: string) => {
        const account = await store.db.write(tx => store.createUser(tx, local.admin.principal, login));
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, account.user.id)),
            login,
            'synthetic password 123'
        );
        const response = await post('/auth/login', { login, password: 'synthetic password 123' });
        const session = (await response.json()) as { proof: string; csrf: string };
        return {
            account,
            headers: {
                cookie: response.headers.get('set-cookie')!.split(';')[0]!,
                'x-clowdy-proof': session.proof,
                'x-clowdy-csrf': session.csrf,
            },
        };
    };
    const alice = await person('alice');
    const bob = await person('bobby');
    // Own-Organization administrators get the same answer for unknown and unrelated accounts.
    const unrelated = await post(
        '/auth/members',
        {
            teamId: local.team.id,
            userId: alice.account.user.id,
            membership: { role: 'member', spaceAccess: 'all' },
        },
        headers
    );
    const unknown = await post(
        '/auth/members',
        {
            teamId: local.team.id,
            userId: 'unknown-account',
            membership: { role: 'member', spaceAccess: 'all' },
        },
        headers
    );
    expect([unrelated.status, unknown.status]).toEqual([403, 403]);
    expect(await unrelated.json()).toEqual(await unknown.json());

    const race = await store.db.write(tx =>
        invites.issue(tx, owner, {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [space.id],
        })
    );
    const results = await Promise.all([
        post('/auth/invitations/accept', { token: race.token }, alice.headers),
        post('/auth/invitations/accept', { token: race.token }, bob.headers),
    ]);
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    const winner = results[0]!.status === 200 ? alice : bob;
    const userId = winner.account.user.id;
    const principal = { backendId: store.backendId, kind: 'client' as const, userId };
    expect((await store.db.write(tx => store.spaces(tx, principal))).map(s => s.id)).toEqual([space.id]);
    expect(await store.db.write(tx => store.access.canUseSpace(tx, hidden.id, userId))).toBe(false);
    const second = await store.db.write(tx =>
        invites.issue(tx, owner, { teamId: other.id, role: 'member', spaceAccess: 'all' })
    );
    expect((await post('/auth/invitations/accept', { token: second.token }, winner.headers)).status).toBe(200);
    const change = (membership: unknown) =>
        post('/auth/members', { teamId: local.team.id, userId, membership }, headers);
    expect((await change({ role: 'admin', spaceAccess: 'all' })).status).toBe(200);
    expect(await store.db.write(tx => store.access.isAdmin(tx, local.team.id, userId))).toBe(true);
    expect((await change({ role: 'member', spaceAccess: 'selected', spaceIds: [space.id] })).status).toBe(200);
    expect(
        (await post('/auth/invitations', { teamId: local.team.id, role: 'member', spaceAccess: 'all' }, winner.headers))
            .status
    ).toBe(403);
    expect((await change(null)).status).toBe(200);
    expect(await store.db.write(tx => store.access.canUseSpace(tx, space.id, userId))).toBe(false);
    expect(await store.db.write(tx => store.access.isMember(tx, other.id, userId))).toBe(true);
    await expect(store.db.write(tx => store.users(tx, principal, local.team.id))).rejects.toThrow();
    const { BackendTasks } = await import('../src/backend/tasks');
    await expect(store.db.read(tx => new BackendTasks(store).board(tx, principal, space.id))).rejects.toThrow();
    const input = { teamId: local.team.id, role: 'member', spaceAccess: 'all' };
    expect((await post('/auth/invitations', input, { cookie })).status).toBe(401);
    expect((await post('/auth/invitations', input, { ...headers, 'x-clowdy-csrf': 'wrong' })).status).toBe(403);
    expect((await post('/auth/invitations', input, { ...headers, origin: 'http://foreign.example' })).status).toBe(403);
    const issued = await post('/auth/invitations', input, headers);
    expect(issued.status).toBe(200);
    const invitation = (await issued.json()) as { token: string };
    expect((await post('/auth/invitations/inspect', { token: invitation.token })).status).toBe(200);
    expect(
        (
            await post('/auth/invitations/register', {
                token: invitation.token,
                name: 'New',
                login: 'newperson',
                password: 'synthetic password 123',
            })
        ).status
    ).toBe(200);
    expect(
        (
            await post('/auth/invitations/register', {
                token: invitation.token,
                name: 'Again',
                login: 'again',
                password: 'synthetic password 123',
            })
        ).status
    ).toBe(409);
    expect(
        (await post('/auth/members', { teamId: local.team.id, userId: local.user.id, membership: null }, headers))
            .status
    ).toBe(409);
});

test('invitation expiry and its lifecycle audit commit together after a failed write', async () => {
    const { store, raw, local, owner, invites } = await fixture();
    const invitation = await store.db.write(tx =>
        invites.issue(tx, owner, {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'all',
            expiresIn: 60000,
        })
    );
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try {
        raw.exec(`CREATE TRIGGER reject_expiry_audit BEFORE INSERT ON audit_events
            WHEN NEW.action='invitation.expired' BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END`);
        await expect(store.db.write(tx => invites.list(tx, owner, local.team.id))).rejects.toThrow(
            'synthetic disk failure'
        );
        raw.exec('DROP TRIGGER reject_expiry_audit');
        expect(
            (await store.db.write(tx => invites.list(tx, owner, local.team.id))).find(row => row.id === invitation.id)
                ?.state
        ).toBe('expired');
        const events = (await store.db.write(tx => store.auditEvents(tx, owner, { teamId: local.team.id }))).events;
        expect(events.filter(event => event.action === 'invitation.expired')).toHaveLength(1);
    } finally {
        clock.mockRestore();
    }
});

test.each(['demoted', 'removed', 'disabled'] as const)(
    'pending invitation requires current issuer authority: %s',
    async state => {
        const { store, local, invites } = await fixture();
        const issuer = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Issuer'));
        const recipient = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Recipient'));
        await store.db.write(tx =>
            store.setMembership(tx, local.admin.principal, local.team.id, issuer.user.id, 'admin')
        );
        const invitation = await store.db.write(tx =>
            invites.issue(tx, issuer.credential.principal, {
                teamId: local.team.id,
                role: 'member',
                spaceAccess: 'all',
            })
        );
        if (state === 'disabled')
            await store.db.write(tx => store.setUserDisabled(tx, local.admin.principal, issuer.user.id, true));
        else
            await store.db.write(tx =>
                store.setMembership(
                    tx,
                    local.admin.principal,
                    local.team.id,
                    issuer.user.id,
                    state === 'removed' ? null : 'member'
                )
            );
        await expect(store.db.write(tx => invites.accept(tx, recipient.user.id, invitation.token))).rejects.toThrow();
        expect(await store.db.write(tx => store.access.membership(tx, local.team.id, recipient.user.id))).toBeNull();
        expect(
            (await store.db.write(tx => invites.list(tx, local.admin.principal, local.team.id))).find(
                row => row.id === invitation.id
            )?.state
        ).toBe('pending');
    }
);

test('v13 upgrade recovers invitation authority without changing accepted memberships or records', async () => {
    const { store, raw, local, owner, invites } = await fixture();
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Member'));
    const input = { teamId: local.team.id, role: 'member' as const, spaceAccess: 'all' as const };
    const accepted = await store.db.write(tx => invites.issue(tx, owner, input));
    await store.db.write(tx => invites.accept(tx, member.user.id, accepted.token));
    const pending = await store.db.write(tx => invites.issue(tx, owner, input));
    const directory = dirname(raw.filename);
    raw.exec(
        'DROP TABLE IF EXISTS idempotency_keys; DROP TABLE IF EXISTS client_trust_requests; DROP TABLE IF EXISTS client_trust; DROP TABLE IF EXISTS client_trust_anchors; DROP TABLE IF EXISTS session_metadata; DROP TRIGGER IF EXISTS workspace_user_disabled; DROP TRIGGER IF EXISTS workspace_membership_deleted; DROP TABLE workspace_grant_epochs; DROP TABLE workspace_user_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; DROP TABLE IF EXISTS invitation_targets; ALTER TABLE invitations DROP COLUMN issuer; PRAGMA user_version=13'
    );
    await store.close();
    raw.close();
    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    const recovered = new BackendInvitations(upgraded);
    expect((await upgraded.db.write(tx => recovered.inspect(tx, pending.token))).role).toBe('member');
    expect(
        (await upgraded.db.write(tx => recovered.list(tx, owner, local.team.id))).find(row => row.id === accepted.id)
    ).toMatchObject({
        state: 'accepted',
        acceptedUserId: member.user.id,
    });
    expect((await upgraded.db.write(tx => upgraded.access.membership(tx, local.team.id, member.user.id)))?.role).toBe(
        'member'
    );
});

test('targeted email invitations surface in mine() for verified recipients and support acceptById and declineById', async () => {
    const { store, raw, local, owner, other, invites } = await fixture();
    const bob = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Bob'));
    const eve = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Eve'));
    raw.run('INSERT INTO account_emails (email, userId, verifiedAt) VALUES (?,?,?)', [
        'bob@example.com',
        bob.user.id,
        Date.now(),
    ]);
    raw.run('INSERT INTO account_emails (email, userId, verifiedAt) VALUES (?,?,?)', [
        'eve@example.com',
        eve.user.id,
        Date.now(),
    ]);

    const inv1 = await store.db.write(tx =>
        invites.issue(tx, owner, {
            teamId: other.id,
            role: 'member',
            spaceAccess: 'all',
            email: 'Bob@Example.COM',
        })
    );
    expect(inv1.inviteeEmail).toBe('bob@example.com');

    const bobPending = await store.db.write(tx => invites.mine(tx, bob.credential.principal));
    expect(bobPending).toHaveLength(1);
    expect(bobPending[0]).toMatchObject({
        id: inv1.id,
        organization: { id: other.id, name: 'Other' },
        inviteeEmail: 'bob@example.com',
    });
    expect(await store.db.write(tx => invites.mine(tx, eve.credential.principal))).toEqual([]);

    await expect(store.db.write(tx => invites.acceptById(tx, eve.user.id, inv1.id))).rejects.toThrow();
    await expect(store.db.write(tx => invites.declineById(tx, eve.user.id, inv1.id))).rejects.toThrow();

    await store.db.write(tx => invites.acceptById(tx, bob.user.id, inv1.id));
    expect(await store.db.write(tx => invites.mine(tx, bob.credential.principal))).toEqual([]);
    expect((await store.db.read(tx => store.access.membership(tx, other.id, bob.user.id)))?.role).toBe('member');

    await expect(
        store.db.write(tx =>
            invites.issue(tx, owner, {
                teamId: other.id,
                role: 'member',
                spaceAccess: 'all',
                email: 'bob@example.com',
            })
        )
    ).rejects.toThrow();

    const inv2 = await store.db.write(tx =>
        invites.issue(tx, owner, {
            teamId: other.id,
            role: 'member',
            spaceAccess: 'all',
            email: 'eve@example.com',
        })
    );
    await store.db.write(tx => invites.declineById(tx, eve.user.id, inv2.id));
    expect(await store.db.write(tx => invites.mine(tx, eve.credential.principal))).toEqual([]);
    expect(await store.db.read(tx => store.access.membership(tx, other.id, eve.user.id))).toBeNull();
});

test('personal organizations refuse invitations and additional members', async () => {
    const { store, local, owner, invites } = await fixture();
    const bob = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Bob'));
    const personalOrgId = await store.db.write(tx => store.ensurePersonalOrganization(tx, bob.user.id));

    await expect(
        store.db.write(tx =>
            invites.issue(tx, bob.credential.principal, {
                teamId: personalOrgId,
                role: 'member',
                spaceAccess: 'all',
            })
        )
    ).rejects.toThrow('Personal organizations cannot invite people');

    await expect(
        store.db.write(tx => store.setMembership(tx, local.admin.principal, personalOrgId, local.user.id, 'member'))
    ).rejects.toThrow('Personal organizations cannot have other members');

    await expect(
        store.db.write(tx => store.setMembership(tx, local.admin.principal, personalOrgId, bob.user.id, null))
    ).rejects.toThrow('Personal organizations cannot have other members');

    expect(await store.db.read(tx => store.access.membership(tx, personalOrgId, local.user.id))).toBeNull();
    expect((await store.db.read(tx => store.access.membership(tx, personalOrgId, bob.user.id)))?.role).toBe('admin');
    expect(owner.backendId).toBe(store.backendId);
});
