import { randomBytes } from 'node:crypto';

import { BackendAuth, normalizeEmail, validPassword } from './auth';
import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { nameOf } from './names';

import type { BackendInvitation, BackendInvitationInput, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';

interface Row extends Omit<BackendInvitation, 'spaceIds'> {
    spaceIds: string;
    hash: string;
    issuer: string | null;
    inviteeEmail?: string | null;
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
    ...(row.inviteeEmail && { inviteeEmail: row.inviteeEmail }),
});
/** Invitations with an email target require a verified address, even when accepted by token. */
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
    private async assertNotPersonalOrganization(tx: BackendTransaction, teamId: string) {
        if (await tx.one(`SELECT 1 FROM personal_organizations WHERE "teamId"=$1`, [teamId]))
            throw new BackendError('invalid', 'Personal organizations cannot invite people');
    }
    async list(tx: BackendTransaction, actor: BackendPrincipal, teamId: string) {
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.expire(tx);
        return (
            (await tx.all(
                `SELECT i.*, t.email AS "inviteeEmail" FROM invitations i LEFT JOIN invitation_targets t ON t."invitationId"=i.id WHERE i."teamId"=$1 ORDER BY i."expiresAt", i.id`,
                [teamId]
            )) as Row[]
        ).map(metadata);
    }
    async issue(tx: BackendTransaction, actor: BackendPrincipal, input: BackendInvitationInput) {
        if (!input || typeof input.teamId !== 'string') throw new BackendError('invalid');
        await this.store.assertTeamAdmin(tx, actor, input.teamId);
        if (!(await tx.one(`SELECT 1 FROM teams WHERE id=$1`, [input.teamId]))) throw new BackendError('not_found');
        await this.assertNotPersonalOrganization(tx, input.teamId);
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
        let inviteeEmail: string | undefined;
        let inviteeUserId: string | null = null;
        if (input.email !== undefined) {
            if (typeof input.email !== 'string') throw new BackendError('invalid');
            const trimmed = input.email.trim();
            if (trimmed) {
                const normalized = normalizeEmail(trimmed);
                if (!normalized) throw new BackendError('invalid', 'Enter a valid email address');
                inviteeEmail = normalized;
                const matched = (await tx.one(`SELECT "userId" FROM account_emails WHERE email=$1`, [
                    inviteeEmail,
                ])) as { userId: string } | null;
                if (matched) {
                    if (await this.store.access.membership(tx, input.teamId, matched.userId))
                        throw new BackendError('conflict', 'This person is already a member of the organization');
                    inviteeUserId = matched.userId;
                }
            }
        }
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
            ...(inviteeEmail && { inviteeEmail }),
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
        if (inviteeEmail) {
            await tx.execute(`INSERT INTO invitation_targets ("invitationId",email,"userId") VALUES ($1,$2,$3)`, [
                row.id,
                inviteeEmail,
                inviteeUserId,
            ]);
        }
        await this.store.audit(tx, actor, 'invitation.issued', row.teamId, null, {
            id: row.id,
            role: row.role,
            spaceAccess: row.spaceAccess,
            spaceIds: spaces,
            expiresAt: databaseNumber(row.expiresAt),
        });
        return { ...metadata(row), token };
    }
    async mine(tx: BackendTransaction, actor: BackendPrincipal): Promise<BackendInvitation[]> {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        if (!(await this.store.isActiveUser(tx, actor.userId))) throw new BackendError('unauthorized');
        await this.expire(tx);
        const rows = (await tx.all(
            `SELECT i.*, t.email AS "inviteeEmail", teams.name AS "orgName"
             FROM invitations i
             JOIN invitation_targets t ON t."invitationId"=i.id
             JOIN teams ON teams.id=i."teamId"
             WHERE i.state='pending' AND i."expiresAt">$1
               AND EXISTS (SELECT 1 FROM account_emails ae WHERE ae."userId"=$2 AND ae.email=t.email)
             ORDER BY i."expiresAt", i.id`,
            [Date.now(), actor.userId]
        )) as (Row & { inviteeEmail: string; orgName: string })[];
        const results: BackendInvitation[] = [];
        for (const row of rows) {
            if (await this.store.access.membership(tx, row.teamId, actor.userId)) continue;
            if (!(await this.validIssuer(tx, row))) continue;
            results.push({
                ...metadata(row),
                organization: { id: row.teamId, name: row.orgName },
            });
        }
        return results;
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
    private async validIssuer(tx: BackendTransaction, row: Row): Promise<boolean> {
        const issuer = row.issuer ? (JSON.parse(row.issuer) as { kind: string; userId?: string }) : null;
        return Boolean(
            issuer &&
                (issuer.kind === 'admin' ||
                    (issuer.kind === 'user' &&
                        issuer.userId &&
                        (await this.store.isActiveUser(tx, issuer.userId)) &&
                        (await this.store.access.isAdmin(tx, row.teamId, issuer.userId))))
        );
    }
    private async pending(tx: BackendTransaction, token: string): Promise<Row> {
        if (typeof token !== 'string' || token.length > 128) throw new BackendError('invalid');
        const row = (await tx.one(
            `SELECT i.*, t.email AS "inviteeEmail" FROM invitations i
                    LEFT JOIN invitation_targets t ON t."invitationId"=i.id
                    WHERE i.hash=$1 AND i.state='pending' AND i."expiresAt">$2`,
            [digest(token), Date.now()]
        )) as Row | null;
        if (!row || !(await this.validIssuer(tx, row))) throw new BackendError('conflict');
        return row;
    }
    private async targetedRow(tx: BackendTransaction, userId: string, invitationId: string): Promise<Row> {
        if (typeof invitationId !== 'string' || !invitationId) throw new BackendError('invalid');
        if (!(await this.store.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
        const row = (await tx.one(
            `SELECT i.*, t.email AS "inviteeEmail"
             FROM invitations i
             JOIN invitation_targets t ON t."invitationId"=i.id
             WHERE i.id=$1`,
            [invitationId]
        )) as Row | null;
        if (!row) throw new BackendError('conflict');
        await this.assertRecipient(tx, userId, row);
        if (
            row.state !== 'pending' ||
            databaseNumber(row.expiresAt) <= Date.now() ||
            !(await this.validIssuer(tx, row))
        ) {
            throw new BackendError('conflict');
        }
        return row;
    }
    private async assertRecipient(tx: BackendTransaction, userId: string, row: Row) {
        if (
            row.inviteeEmail &&
            !(await tx.one(`SELECT 1 FROM account_emails WHERE "userId"=$1 AND email=$2`, [userId, row.inviteeEmail]))
        )
            throw new BackendError('forbidden');
    }
    async signupEmail(tx: BackendTransaction, token: string): Promise<string> {
        const { inviteeEmail } = await this.pending(tx, token);
        if (!inviteeEmail) throw new BackendError('invalid');
        return inviteeEmail;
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
            ...(row.inviteeEmail && { inviteeEmail: row.inviteeEmail }),
        };
    }
    private async grantMembership(tx: BackendTransaction, userId: string, row: Row) {
        await this.assertNotPersonalOrganization(tx, row.teamId);
        if (await this.store.access.membership(tx, row.teamId, userId)) throw new BackendError('conflict');
        // Only this consumed, scoped capability can add a membership for a signed-in account.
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
    async accept(tx: BackendTransaction, userId: string, token: string) {
        if (!(await this.store.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
        const row = await this.pending(tx, token);
        await this.assertRecipient(tx, userId, row);
        return this.grantMembership(tx, userId, row);
    }
    async acceptById(tx: BackendTransaction, userId: string, invitationId: string) {
        const row = await this.targetedRow(tx, userId, invitationId);
        return this.grantMembership(tx, userId, row);
    }
    async declineById(tx: BackendTransaction, userId: string, invitationId: string) {
        const row = await this.targetedRow(tx, userId, invitationId);
        await tx.execute(`UPDATE invitations SET state='revoked' WHERE id=$1 AND state='pending'`, [row.id]);
        await this.store.audit(
            tx,
            { kind: 'client', backendId: this.store.backendId, userId },
            'invitation.declined',
            row.teamId,
            userId,
            { id: row.id }
        );
        return { ok: true as const };
    }
    async register(token: string, name: string, login: string, password: string) {
        await this.store.db.read(async tx => {
            if ((await this.pending(tx, token)).inviteeEmail) throw new BackendError('forbidden');
        });
        name = nameOf(name);
        if (typeof login !== 'string' || !/^[a-z0-9._-]{3,64}$/i.test(login) || !validPassword(password))
            throw new BackendError('invalid');
        login = login.toLowerCase();
        await new BackendAuth(this.store).reserveInvitationRegistration();
        const hash = await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
        return this.store.db.write(async tx => {
            if ((await this.pending(tx, token)).inviteeEmail) throw new BackendError('forbidden');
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
