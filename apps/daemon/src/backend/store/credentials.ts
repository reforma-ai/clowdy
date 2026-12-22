import { randomBytes } from 'node:crypto';

import { digest } from '../crypto';
import { queryOne } from '../database';
import { BackendError } from '../errors';

import type { BackendCredential, BackendPrincipal } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

export async function issueCredential(tx: BackendTransaction, principal: BackendPrincipal): Promise<BackendCredential> {
    const token = randomBytes(32).toString('base64url');
    await tx.execute('INSERT INTO credentials VALUES ($1,$2)', [digest(token), JSON.stringify(principal)]);
    if (principal.kind === 'client')
        await tx.execute('INSERT INTO credential_lifecycle VALUES ($1,$2,$3,NULL)', [
            digest(token),
            crypto.randomUUID(),
            principal.userId,
        ]);
    return { token, principal };
}

/** A disabled account's member credentials stop working at once; enabling the account restores them. */
export async function authenticateCredential(tx: BackendTransaction, token: string): Promise<BackendPrincipal> {
    const hash = digest(token);
    const row = await queryOne<{ principal: string }>(tx, 'SELECT principal FROM credentials WHERE hash=$1', [hash]);
    if (!row) throw new BackendError('unauthorized');
    const lifetime = await queryOne<{ expiresAt: number | null }>(
        tx,
        'SELECT "expiresAt" FROM credential_lifecycle WHERE hash=$1',
        [hash]
    );
    if (lifetime?.expiresAt && lifetime.expiresAt <= Date.now()) throw new BackendError('unauthorized');
    const principal = JSON.parse(row.principal) as BackendPrincipal;
    if (
        principal.kind === 'client' &&
        !(await queryOne(tx, 'SELECT 1 FROM users WHERE id=$1 AND "disabledAt" IS NULL', [principal.userId]))
    )
        throw new BackendError('unauthorized');
    // A machine acts for its owner, so a disabled owner's worker credential stops too (and works again on enabling).
    if (
        principal.kind === 'worker' &&
        (await queryOne(
            tx,
            'SELECT 1 FROM machines JOIN users ON users.id=machines."ownerUserId" WHERE machines.id=$1 AND users."disabledAt" IS NOT NULL',
            [principal.machineId]
        ))
    )
        throw new BackendError('unauthorized');
    return principal;
}

/** Stable credential identifier (`credential_lifecycle.id`) for a client bearer token, if present. */
export async function credentialLifecycleId(tx: BackendTransaction, token: string): Promise<string | null> {
    const row = await queryOne<{ id: string }>(tx, 'SELECT id FROM credential_lifecycle WHERE hash=$1', [
        digest(token),
    ]);
    return row?.id ?? null;
}

export async function revokeClientTrustEntry(tx: BackendTransaction, userId: string, id: string): Promise<void> {
    await tx.execute(
        `DELETE FROM client_trust_requests WHERE "clientId" IN (SELECT id FROM client_trust WHERE id=$1 AND "userId"=$2) OR "issuerId" IN (SELECT id FROM client_trust WHERE id=$1 AND "userId"=$2)`,
        [id, userId]
    );
    // Deleting the unique request invalidates its code. Advance the epoch only when revoking an approval.
    await tx.execute(
        `UPDATE client_trust SET "approvedAt"=NULL,epoch=epoch+1 WHERE id=$1 AND "userId"=$2 AND "approvedAt" IS NOT NULL`,
        [id, userId]
    );
}

export function assertAdminPrincipal(backendId: string, actor: BackendPrincipal): void {
    if (actor.backendId !== backendId || actor.kind !== 'admin') throw new BackendError('forbidden');
}

/** The server's administrative credential, or an active administrator of the Organization. */
export async function assertTeamAdminPrincipal(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<void> {
    if (actor.backendId === backendId && actor.kind === 'admin') return;
    if (actor.backendId !== backendId || actor.kind !== 'client' || !(await access.isAdmin(tx, teamId, actor.userId)))
        throw new BackendError('forbidden');
}

export async function assertTeamMemberPrincipal(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<void> {
    if (actor.backendId !== backendId || actor.kind !== 'client' || !(await access.isMember(tx, teamId, actor.userId)))
        throw new BackendError('forbidden');
}
