import { randomBytes } from 'node:crypto';

import { BackendAuth, validPassword } from './auth';
import { databaseNumber } from './database';
import { BackendError, digest, nameOf } from './store';

import type { BackendInvitation, BackendInvitationInput, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from './database';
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
    expiresAt: databaseNumber(row.expiresAt),
    state: row.state,
    acceptedUserId: row.acceptedUserId,
});
/** Bearer invitation grants membership to the authenticated identity, never to an asserted email. */
export class BackendInvitations {
    constructor(readonly store: BackendStore) {}
    private async expire(tx: BackendTransaction) {
        const rows = (await tx.all(
            `UPDATE invitations SET state='expired' WHERE state='pending' AND "expiresAt"<=$1 RETURNING "teamId",id`,
            [Date.now()]
        )) as { teamId: string; id: string }[];
        for (const row of rows)
            await this.store.audit(
                tx,
                { kind: 'admin', backendId: this.store.backendId },
                'invitation.expired',
                row.teamId,
                null,
                { id: row.id }
            );
    }
    async list(tx: BackendTransaction, actor: BackendPrincipal, teamId: string) {
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.expire(tx);
        return (
            (await tx.all(`SELECT * FROM invitations WHERE "teamId"=$1 ORDER BY "expiresAt",id`, [teamId])) as Row[]
        ).map(metadata);
    }
    async issue(tx: BackendTransaction, actor: BackendPrincipal, input: BackendInvitationInput) {
        if (!input || typeof input.teamId !== 'string') throw new BackendError('invalid');
        await this.store.assertTeamAdmin(tx, actor, input.teamId);
        if (!(await tx.one(`SELECT 1 FROM teams WHERE id=$1`, [input.teamId]))) throw new BackendError('not_found');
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
            if (!(await tx.one(`SELECT 1 FROM spaces WHERE id=$1 AND "teamId"=$2`, [id, input.teamId])))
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
        await tx.execute(
            `INSERT INTO invitations (id,hash,"teamId",role,"spaceAccess","spaceIds","expiresAt",state,issuer) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
                row.id,
                row.hash,
                row.teamId,
                row.role,
                row.spaceAccess,
                row.spaceIds,
                row.expiresAt,
                row.state,
                JSON.stringify(actor.kind === 'client' ? { kind: 'user', userId: actor.userId } : { kind: 'admin' }),
            ]
        );
        await this.store.audit(tx, actor, 'invitation.issued', row.teamId, null, {
            id: row.id,
            role: row.role,
            spaceAccess: row.spaceAccess,
            spaceIds: spaces,
            expiresAt: databaseNumber(row.expiresAt),
        });
        return { ...metadata(row), token };
    }
    async revoke(tx: BackendTransaction, actor: BackendPrincipal, teamId: string, id: string) {
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.expire(tx);
        const row = await tx.one(
            `UPDATE invitations SET state='revoked' WHERE id=$1 AND "teamId"=$2 AND state='pending' RETURNING id`,
            [id, teamId]
        );
        if (!row) throw new BackendError('conflict');
        await this.store.audit(tx, actor, 'invitation.revoked', teamId, null, { id });
    }
    private async pending(tx: BackendTransaction, token: string): Promise<Row> {
        if (typeof token !== 'string' || token.length > 128) throw new BackendError('invalid');
        const row = (await tx.one(`SELECT * FROM invitations WHERE hash=$1 AND state='pending' AND "expiresAt">$2`, [
            digest(token),
            Date.now(),
        ])) as Row | null;
        if (!row) throw new BackendError('conflict');
        const issuer = row.issuer ? (JSON.parse(row.issuer) as { kind: string; userId?: string }) : null;
        if (
            !issuer ||
            (issuer.kind !== 'admin' &&
                (issuer.kind !== 'user' ||
                    !issuer.userId ||
                    !(await this.store.isActiveUser(tx, issuer.userId)) ||
                    !(await this.store.access.isAdmin(tx, row.teamId, issuer.userId))))
        )
            throw new BackendError('conflict');
        return row;
    }
    async inspect(tx: BackendTransaction, token: string) {
        const row = await this.pending(tx, token);
        const organization = await tx.one(`SELECT id,name FROM teams WHERE id=$1`, [row.teamId]);
        const spaces = await Promise.all(
            (JSON.parse(row.spaceIds) as string[]).map(
                async id => await tx.one(`SELECT id,name FROM spaces WHERE id=$1 AND "teamId"=$2`, [id, row.teamId])
            )
        );
        return {
            organization,
            role: row.role,
            spaceAccess: row.spaceAccess,
            spaces,
            expiresAt: databaseNumber(row.expiresAt),
        };
    }
    async accept(tx: BackendTransaction, userId: string, token: string) {
        if (!(await this.store.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
        const row = await this.pending(tx, token);
        if (await this.store.access.membership(tx, row.teamId, userId)) throw new BackendError('conflict');
        // Only this consumed, scoped capability can add a membership for a browser account.
        await this.store.setMembership(tx, { kind: 'admin', backendId: this.store.backendId }, row.teamId, userId, {
            role: row.role,
            spaceAccess: row.spaceAccess,
            spaceIds: row.spaceAccess === 'selected' ? JSON.parse(row.spaceIds) : undefined,
        });
        await tx.execute(`UPDATE invitations SET state='accepted',"acceptedUserId"=$1 WHERE id=$2`, [userId, row.id]);
        await this.store.audit(
            tx,
            { kind: 'client', backendId: this.store.backendId, userId },
            'invitation.accepted',
            row.teamId,
            userId,
            { id: row.id }
        );
        return { ok: true as const };
    }
    async register(token: string, name: string, login: string, password: string) {
        await this.store.db.read(tx => this.pending(tx, token));
        name = nameOf(name);
        if (typeof login !== 'string' || !/^[a-z0-9._-]{3,64}$/i.test(login) || !validPassword(password))
            throw new BackendError('invalid');
        login = login.toLowerCase();
        await new BackendAuth(this.store).reserveInvitationRegistration();
        const hash = await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
        return this.store.db.write(async tx => {
            await this.pending(tx, token);
            if (await tx.one(`SELECT 1 FROM account_passwords WHERE login=$1`, [login]))
                throw new BackendError('conflict');
            const userId = crypto.randomUUID();
            await tx.execute(`INSERT INTO users (id,name) VALUES ($1,$2)`, [userId, name]);
            await tx.execute(`INSERT INTO account_passwords VALUES ($1,$2,$3)`, [userId, login, hash]);
            await this.accept(tx, userId, token);
            await this.store.audit(
                tx,
                { kind: 'client', backendId: this.store.backendId, userId },
                'user.created',
                null,
                userId
            );
            return { ok: true as const };
        });
    }
}
