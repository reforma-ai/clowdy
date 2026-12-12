import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendInvitations } from '../src/backend/invitations';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-invitations-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BackendStore(dir);
    cleanup.push(() => store.close());
    const local = store.bootstrap()!;
    const owner = local.client.principal;
    const other = store.createTeam(local.admin.principal, 'Other', local.user.id);
    const space = store.createSpace(owner, local.team.id, 'Allowed');
    const hidden = store.createSpace(owner, local.team.id, 'Hidden');
    return {
        store,
        local,
        owner,
        other,
        space,
        hidden,
        invites: new BackendInvitations(store),
        auth: new BackendAuth(store),
    };
}
test('one backend account accepts scoped invitations to multiple Organizations and removal preserves unrelated access', () => {
    const { store, local, owner, other, space, hidden, invites } = fixture();
    const member = store.createUser(local.admin.principal, 'Member');
    const first = invites.issue(owner, {
        teamId: local.team.id,
        role: 'member',
        spaceAccess: 'selected',
        spaceIds: [space.id],
    });
    invites.accept(member.user.id, first.token);
    const second = invites.issue(owner, { teamId: other.id, role: 'member', spaceAccess: 'all' });
    invites.accept(member.user.id, second.token);
    const later = store.createSpace(owner, other.id, 'Future');
    expect(
        store
            .spaces(member.credential.principal)
            .map(s => s.id)
            .sort()
    ).toEqual([space.id, later.id].sort());
    expect(store.access.canUseSpace(hidden.id, member.user.id)).toBe(false);
    store.setMembership(owner, local.team.id, member.user.id, null);
    expect(store.spaces(member.credential.principal).map(s => s.id)).toEqual([later.id]);
    expect(store.authenticate(member.credential.token).kind).toBe('client');
    expect(invites.list(owner, local.team.id)[0]).toMatchObject({ state: 'accepted', acceptedUserId: member.user.id });
    expect(JSON.stringify(invites.list(owner, local.team.id))).not.toContain(first.token);
});
test('invitation-only registration races have one winner and reuse cannot create another account', async () => {
    const { store, local, owner, invites, auth } = fixture();
    const invite = invites.issue(owner, { teamId: local.team.id, role: 'member', spaceAccess: 'all' });
    const results = await Promise.allSettled([
        invites.register(invite.token, 'One', 'one', 'synthetic password 123'),
        invites.register(invite.token, 'Two', 'two', 'synthetic password 123'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(store.users(owner, local.team.id)).toHaveLength(2);
    const login = results[0]!.status === 'fulfilled' ? 'one' : 'two';
    const session = await auth.login(login, 'synthetic password 123', 'http://localhost:1234');
    expect(store.access.isMember(local.team.id, session.userId)).toBe(true);
    expect(() => invites.accept(session.userId, invite.token)).toThrow();
    await expect(invites.register('invalid', 'Three', 'three', 'synthetic password 123')).rejects.toThrow();
});
test('expiry revocation Organization authority and existing membership protect account scope', () => {
    const { store, local, owner, other, space, invites } = fixture();
    const member = store.createUser(local.admin.principal, 'Member');
    const input = { teamId: local.team.id, role: 'member' as const, spaceAccess: 'all' as const };
    const revoked = invites.issue(owner, input);
    expect(() => invites.revoke(owner, other.id, revoked.id)).toThrow();
    invites.revoke(owner, local.team.id, revoked.id);
    expect(() => invites.accept(member.user.id, revoked.token)).toThrow();
    const expired = invites.issue(owner, { ...input, expiresIn: 60000 });
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now + 61000);
    try {
        expect(() => invites.inspect(expired.token)).toThrow();
        expect(() => invites.accept(member.user.id, expired.token)).toThrow();
        expect(invites.list(owner, local.team.id).find(i => i.id === expired.id)?.state).toBe('expired');
    } finally {
        clock.mockRestore();
    }
    expect(() => invites.issue(member.credential.principal, input)).toThrow();
    expect(() => invites.list(member.credential.principal, local.team.id)).toThrow();
    expect(() =>
        invites.issue(owner, { ...input, teamId: other.id, spaceAccess: 'selected', spaceIds: [space.id] })
    ).toThrow();
    const duplicate = invites.issue(owner, { ...input, role: 'admin' });
    store.setMembership(local.admin.principal, local.team.id, member.user.id, 'member');
    expect(() => invites.accept(member.user.id, duplicate.token)).toThrow();
    expect(store.access.membership(local.team.id, member.user.id)?.role).toBe('member');
    expect(store.auditEvents(owner, { teamId: local.team.id }).events.map(e => e.action)).toContain(
        'invitation.expired'
    );
});

test('browser invitation management retains proof CSRF and same-origin boundaries', async () => {
    const { store, local, auth, invites, owner, other, space, hidden } = fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(auth.setupLink(local.admin.principal, local.user.id), 'owner', 'synthetic password 123');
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
        const account = store.createUser(local.admin.principal, login);
        await auth.setup(auth.setupLink(local.admin.principal, account.user.id), login, 'synthetic password 123');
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

    const race = invites.issue(owner, {
        teamId: local.team.id,
        role: 'member',
        spaceAccess: 'selected',
        spaceIds: [space.id],
    });
    const results = await Promise.all([
        post('/auth/invitations/accept', { token: race.token }, alice.headers),
        post('/auth/invitations/accept', { token: race.token }, bob.headers),
    ]);
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    const winner = results[0]!.status === 200 ? alice : bob;
    const userId = winner.account.user.id;
    const principal = { backendId: store.backendId, kind: 'client' as const, userId };
    expect(store.spaces(principal).map(s => s.id)).toEqual([space.id]);
    expect(store.access.canUseSpace(hidden.id, userId)).toBe(false);
    const second = invites.issue(owner, { teamId: other.id, role: 'member', spaceAccess: 'all' });
    expect((await post('/auth/invitations/accept', { token: second.token }, winner.headers)).status).toBe(200);
    const change = (membership: unknown) =>
        post('/auth/members', { teamId: local.team.id, userId, membership }, headers);
    expect((await change({ role: 'admin', spaceAccess: 'all' })).status).toBe(200);
    expect(store.access.isAdmin(local.team.id, userId)).toBe(true);
    expect((await change({ role: 'member', spaceAccess: 'selected', spaceIds: [space.id] })).status).toBe(200);
    expect(
        (await post('/auth/invitations', { teamId: local.team.id, role: 'member', spaceAccess: 'all' }, winner.headers))
            .status
    ).toBe(403);
    expect((await change(null)).status).toBe(200);
    expect(store.access.canUseSpace(space.id, userId)).toBe(false);
    expect(store.access.isMember(other.id, userId)).toBe(true);
    expect(() => store.users(principal, local.team.id)).toThrow();
    const { BackendTasks } = await import('../src/backend/tasks');
    expect(() => new BackendTasks(store).board(principal, space.id)).toThrow();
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

test('invitation expiry and its lifecycle audit commit together after a failed write', () => {
    const { store, local, owner, invites } = fixture();
    const invitation = invites.issue(owner, {
        teamId: local.team.id,
        role: 'member',
        spaceAccess: 'all',
        expiresIn: 60000,
    });
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try {
        store.db.exec(`CREATE TRIGGER reject_expiry_audit BEFORE INSERT ON audit_events
            WHEN NEW.action='invitation.expired' BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END`);
        expect(() => invites.list(owner, local.team.id)).toThrow('synthetic disk failure');
        store.db.exec('DROP TRIGGER reject_expiry_audit');
        expect(invites.list(owner, local.team.id).find(row => row.id === invitation.id)?.state).toBe('expired');
        const events = store.auditEvents(owner, { teamId: local.team.id }).events;
        expect(events.filter(event => event.action === 'invitation.expired')).toHaveLength(1);
    } finally {
        clock.mockRestore();
    }
});

test.each(['demoted', 'removed', 'disabled'] as const)(
    'pending invitation requires current issuer authority: %s',
    state => {
        const { store, local, invites } = fixture();
        const issuer = store.createUser(local.admin.principal, 'Issuer');
        const recipient = store.createUser(local.admin.principal, 'Recipient');
        store.setMembership(local.admin.principal, local.team.id, issuer.user.id, 'admin');
        const invitation = invites.issue(issuer.credential.principal, {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'all',
        });
        if (state === 'disabled') store.setUserDisabled(local.admin.principal, issuer.user.id, true);
        else
            store.setMembership(
                local.admin.principal,
                local.team.id,
                issuer.user.id,
                state === 'removed' ? null : 'member'
            );
        expect(() => invites.accept(recipient.user.id, invitation.token)).toThrow();
        expect(store.access.membership(local.team.id, recipient.user.id)).toBeNull();
        expect(invites.list(local.admin.principal, local.team.id).find(row => row.id === invitation.id)?.state).toBe(
            'pending'
        );
    }
);

test('v13 upgrade recovers invitation authority without changing accepted memberships or records', () => {
    const { store, local, owner, invites } = fixture();
    const member = store.createUser(local.admin.principal, 'Member');
    const input = { teamId: local.team.id, role: 'member' as const, spaceAccess: 'all' as const };
    const accepted = invites.issue(owner, input);
    invites.accept(member.user.id, accepted.token);
    const pending = invites.issue(owner, input);
    const directory = dirname(store.db.filename);
    store.db.exec(
        'DROP TRIGGER IF EXISTS workspace_user_disabled; DROP TRIGGER IF EXISTS workspace_membership_deleted; DROP TABLE workspace_grant_epochs; DROP TABLE workspace_user_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; ALTER TABLE invitations DROP COLUMN issuer; PRAGMA user_version=13'
    );
    store.close();
    const upgraded = new BackendStore(directory);
    cleanup.push(() => upgraded.close());
    const recovered = new BackendInvitations(upgraded);
    expect(recovered.inspect(pending.token).role).toBe('member');
    expect(recovered.list(owner, local.team.id).find(row => row.id === accepted.id)).toMatchObject({
        state: 'accepted',
        acceptedUserId: member.user.id,
    });
    expect(upgraded.access.membership(local.team.id, member.user.id)?.role).toBe('member');
});
