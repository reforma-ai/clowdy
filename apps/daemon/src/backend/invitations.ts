import { randomBytes } from 'node:crypto';

import { BackendAuth } from './auth';
import { BackendError, digest, nameOf } from './store';

import type { BackendInvitation, BackendInvitationInput, BackendPrincipal } from '@clowdy/protocol';
import type { BackendStore } from './store';

interface Row extends Omit<BackendInvitation, 'spaceIds'> {
    spaceIds: string;
    hash: string;
    issuer: string | null;
}
const metadata = (row: Row): BackendInvitation => ({
    id: row.id,
    teamId: row.teamId,
    role: row.role,
    spaceAccess: row.spaceAccess,
    spaceIds: JSON.parse(row.spaceIds),
    expiresAt: row.expiresAt,
    state: row.state,
    acceptedUserId: row.acceptedUserId,
});
/** Bearer invitation grants membership to the authenticated identity, never to an asserted email. */
export class BackendInvitations {
    constructor(readonly store: BackendStore) {}
    private expire() {
        this.store.db
            .transaction(() => {
                const rows = this.store.db
                    .query(
                        "UPDATE invitations SET state='expired' WHERE state='pending' AND expiresAt<=? RETURNING teamId,id"
                    )
                    .all(Date.now()) as { teamId: string; id: string }[];
                for (const row of rows)
                    this.store.audit(
                        { kind: 'admin', backendId: this.store.backendId },
                        'invitation.expired',
                        row.teamId,
                        null,
                        { id: row.id }
                    );
            })
            .immediate();
    }
    list(actor: BackendPrincipal, teamId: string) {
        this.store.assertTeamAdmin(actor, teamId);
        this.expire();
        return (
            this.store.db.query('SELECT * FROM invitations WHERE teamId=? ORDER BY expiresAt,id').all(teamId) as Row[]
        ).map(metadata);
    }
    issue(actor: BackendPrincipal, input: BackendInvitationInput) {
        return this.store.db
            .transaction(() => {
                if (!input || typeof input.teamId !== 'string') throw new BackendError('invalid');
                this.store.assertTeamAdmin(actor, input.teamId);
                if (!this.store.db.query('SELECT 1 FROM teams WHERE id=?').get(input.teamId))
                    throw new BackendError('not_found');
                if (
                    !['admin', 'member'].includes(input.role) ||
                    !['all', 'selected'].includes(input.spaceAccess) ||
                    (input.role === 'admin' && input.spaceAccess !== 'all')
                )
                    throw new BackendError('invalid');
                if (
                    input.spaceIds !== undefined &&
                    (!Array.isArray(input.spaceIds) ||
                        input.spaceIds.length > 100 ||
                        input.spaceIds.some(id => typeof id !== 'string'))
                )
                    throw new BackendError('invalid');
                const spaces = [...new Set(input.spaceIds ?? [])];
                if (input.spaceAccess === 'all' && spaces.length) throw new BackendError('invalid');
                for (const id of spaces)
                    if (!this.store.db.query('SELECT 1 FROM spaces WHERE id=? AND teamId=?').get(id, input.teamId))
                        throw new BackendError('invalid');
                const lifetime = input.expiresIn ?? 86400000;
                if (!Number.isSafeInteger(lifetime) || lifetime < 60000 || lifetime > 7 * 86400000)
                    throw new BackendError('invalid');
                const token = randomBytes(32).toString('base64url');
                const row = {
                    id: crypto.randomUUID(),
                    hash: digest(token),
                    teamId: input.teamId,
                    role: input.role,
                    spaceAccess: input.spaceAccess,
                    spaceIds: JSON.stringify(spaces),
                    expiresAt: Date.now() + lifetime,
                    state: 'pending',
                    acceptedUserId: null,
                } as Row;
                this.store.db.run(
                    'INSERT INTO invitations (id,hash,teamId,role,spaceAccess,spaceIds,expiresAt,state,issuer) VALUES (?,?,?,?,?,?,?,?,?)',
                    [
                        row.id,
                        row.hash,
                        row.teamId,
                        row.role,
                        row.spaceAccess,
                        row.spaceIds,
                        row.expiresAt,
                        row.state,
                        JSON.stringify(
                            actor.kind === 'client' ? { kind: 'user', userId: actor.userId } : { kind: 'admin' }
                        ),
                    ]
                );
                this.store.audit(actor, 'invitation.issued', row.teamId, null, {
                    id: row.id,
                    role: row.role,
                    spaceAccess: row.spaceAccess,
                    spaceIds: spaces,
                    expiresAt: row.expiresAt,
                });
                return { ...metadata(row), token };
            })
            .immediate();
    }
    revoke(actor: BackendPrincipal, teamId: string, id: string) {
        this.store.db
            .transaction(() => {
                this.store.assertTeamAdmin(actor, teamId);
                this.expire();
                const row = this.store.db
                    .query(
                        "UPDATE invitations SET state='revoked' WHERE id=? AND teamId=? AND state='pending' RETURNING id"
                    )
                    .get(id, teamId);
                if (!row) throw new BackendError('conflict');
                this.store.audit(actor, 'invitation.revoked', teamId, null, { id });
            })
            .immediate();
    }
    private pending(token: string): Row {
        if (typeof token !== 'string' || token.length > 128) throw new BackendError('invalid');
        const row = this.store.db
            .query("SELECT * FROM invitations WHERE hash=? AND state='pending' AND expiresAt>?")
            .get(digest(token), Date.now()) as Row | null;
        if (!row) throw new BackendError('conflict');
        const issuer = row.issuer ? (JSON.parse(row.issuer) as { kind: string; userId?: string }) : null;
        if (
            !issuer ||
            (issuer.kind !== 'admin' &&
                (issuer.kind !== 'user' ||
                    !issuer.userId ||
                    !this.store.isActiveUser(issuer.userId) ||
                    !this.store.access.isAdmin(row.teamId, issuer.userId)))
        )
            throw new BackendError('conflict');
        return row;
    }
    inspect(token: string) {
        const row = this.pending(token);
        const organization = this.store.db.query('SELECT id,name FROM teams WHERE id=?').get(row.teamId);
        const spaces = (JSON.parse(row.spaceIds) as string[]).map(id =>
            this.store.db.query('SELECT id,name FROM spaces WHERE id=? AND teamId=?').get(id, row.teamId)
        );
        return { organization, role: row.role, spaceAccess: row.spaceAccess, spaces, expiresAt: row.expiresAt };
    }
    accept(userId: string, token: string) {
        return this.store.db
            .transaction(() => {
                if (!this.store.isActiveUser(userId)) throw new BackendError('unauthorized');
                const row = this.pending(token);
                if (this.store.access.membership(row.teamId, userId)) throw new BackendError('conflict');
                // Only this consumed, scoped capability can add a membership for a browser account.
                this.store.setMembership({ kind: 'admin', backendId: this.store.backendId }, row.teamId, userId, {
                    role: row.role,
                    spaceAccess: row.spaceAccess,
                    spaceIds: row.spaceAccess === 'selected' ? JSON.parse(row.spaceIds) : undefined,
                });
                this.store.db.run("UPDATE invitations SET state='accepted',acceptedUserId=? WHERE id=?", [
                    userId,
                    row.id,
                ]);
                this.store.audit(
                    { kind: 'client', backendId: this.store.backendId, userId },
                    'invitation.accepted',
                    row.teamId,
                    userId,
                    { id: row.id }
                );
                return { ok: true as const };
            })
            .immediate();
    }
    async register(token: string, name: string, login: string, password: string) {
        this.pending(token);
        name = nameOf(name);
        if (
            typeof login !== 'string' ||
            !/^[a-z0-9._-]{3,64}$/i.test(login) ||
            typeof password !== 'string' ||
            password.length < 12 ||
            password.length > 256
        )
            throw new BackendError('invalid');
        login = login.toLowerCase();
        new BackendAuth(this.store).reserveInvitationRegistration();
        const hash = await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
        return this.store.db
            .transaction(() => {
                this.pending(token);
                if (this.store.db.query('SELECT 1 FROM account_passwords WHERE login=?').get(login))
                    throw new BackendError('conflict');
                const userId = crypto.randomUUID();
                this.store.db.run('INSERT INTO users (id,name) VALUES (?,?)', [userId, name]);
                this.store.db.run('INSERT INTO account_passwords VALUES (?,?,?)', [userId, login, hash]);
                this.accept(userId, token);
                this.store.audit(
                    { kind: 'client', backendId: this.store.backendId, userId },
                    'user.created',
                    null,
                    userId
                );
                return { ok: true as const };
            })
            .immediate();
    }
}
