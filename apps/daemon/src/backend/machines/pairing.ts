import { randomBytes } from 'node:crypto';
import { BACKEND_MACHINE_PLATFORMS } from '@clowdy/protocol';

import { BackendClientTrust } from '../clientTrust';
import { digest } from '../crypto';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { dropMachineCredentials, printable, requireClientUserId } from './access';

import type {
    BackendCredential,
    BackendId,
    BackendMachine,
    BackendMachinePlatform,
    BackendPairing,
    BackendPrincipal,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachinePolicyContext, MachineRow } from './access';

const PAIRING_TTL = 10 * 60000;

export async function createMachinePairing(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    ownerUserId?: unknown,
    linkCredentialId?: string | null
): Promise<BackendPairing> {
    await ctx.cleanup(tx);
    let owner: string;
    if (actor.backendId === ctx.store.backendId && actor.kind === 'admin') {
        owner = printable(ownerUserId, 'ownerUserId');
        if (!(await queryOne(tx, 'SELECT 1 FROM users WHERE id=$1', [owner]))) throw new BackendError('not_found');
        if (!(await ctx.store.isActiveUser(tx, owner))) throw new BackendError('forbidden', 'The account is disabled');
    } else owner = requireClientUserId(ctx.store, actor);
    if (linkCredentialId !== undefined) {
        if (
            actor.kind !== 'client' ||
            !linkCredentialId ||
            linkCredentialId.startsWith('bs:') ||
            !(await queryOne(
                tx,
                `SELECT 1 FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash
                 WHERE l.id=$1 AND l."userId"=$2 AND (l."expiresAt" IS NULL OR l."expiresAt">$3)`,
                [linkCredentialId, owner, Date.now()]
            ))
        )
            throw new BackendError('forbidden');
    }
    const code = randomBytes(16).toString('base64url');
    const expiresAt = Date.now() + PAIRING_TTL;
    await tx.execute('DELETE FROM pairings WHERE "expiresAt"<$1', [Date.now()]);
    await tx.execute('INSERT INTO pairings (hash,"ownerUserId","expiresAt","linkCredentialId") VALUES ($1,$2,$3,$4)', [
        digest(code),
        owner,
        expiresAt,
        linkCredentialId ?? null,
    ]);
    return { code, expiresAt };
}

/** Limits per machine only bound an account when it cannot have any number of them. Removed machines do not count. */
async function assertMachineRoom(tx: BackendTransaction, ctx: MachinePolicyContext, owner: string): Promise<void> {
    const limit = ctx.store.machineLimit;
    if (limit === null) return;
    const machines = await queryOne<{ n: number }>(
        tx,
        'SELECT count(*) AS n FROM machines WHERE "ownerUserId"=$1 AND "revokedAt" IS NULL',
        [owner]
    );
    if (machines!.n >= limit)
        throw new BackendError(
            'conflict',
            `This account has reached its limit of ${limit} devices. Remove one you no longer use to add another.`,
            { key: 'daemon_device_limit', values: { limit } }
        );
}

/** Redeems a pairing code; the code is spent only when the machine is paired. */
export async function redeemMachinePairing(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    body: Record<string, unknown>
): Promise<{
    backendId: BackendId;
    machine: BackendMachine;
    credential: BackendCredential;
}> {
    const code = typeof body.code === 'string' ? body.code : '';
    const machineKey = printable(body.machineKey, 'machineKey');
    const name = nameOf(body.name as string);
    if (!BACKEND_MACHINE_PLATFORMS.includes(body.platform as BackendMachinePlatform))
        throw new BackendError('invalid', 'The platform must be linux, darwin or windows');
    const platform = body.platform as BackendMachinePlatform;
    const arch = printable(body.arch, 'arch', 40);
    if (body.remoteAccess !== undefined && typeof body.remoteAccess !== 'boolean')
        throw new BackendError('invalid', 'remoteAccess must be a boolean');
    const pairing = await queryOne<{ ownerUserId: string; linkCredentialId: string | null }>(
        tx,
        'SELECT "ownerUserId","linkCredentialId" FROM pairings WHERE hash=$1 AND "expiresAt">=$2',
        [digest(code), Date.now()]
    );
    // Same answer for an unknown, spent and expired code.
    if (!pairing) throw new BackendError('unauthorized', 'The pairing code is not valid');
    const owner = pairing.ownerUserId;
    if (!(await ctx.store.isActiveUser(tx, owner))) throw new BackendError('unauthorized');
    let existing = await queryOne<MachineRow>(tx, 'SELECT * FROM machines WHERE "machineKey"=$1', [machineKey]);
    if (existing?.revokedAt && existing.ownerUserId !== owner) {
        // Preserve the former account's identity and history; the new account gets a fresh record.
        await tx.execute('UPDATE machines SET "machineKey"=$1 WHERE id=$2', [crypto.randomUUID(), existing.id]);
        existing = null;
    }
    let machineId: string;
    if (existing && !existing.revokedAt && existing.ownerUserId !== owner)
        throw new BackendError('conflict', 'The machine is paired with another user, who must remove it first');
    // Pairing a machine the account already has keeps working past the limit.
    if (!existing || existing.revokedAt) await assertMachineRoom(tx, ctx, owner);
    if (existing && !existing.revokedAt) {
        // The owner pairs the same worker again: it keeps its identity, shares and Spaces, with a new credential.
        machineId = existing.id;
        await tx.execute('UPDATE machines SET name=$1, platform=$2, arch=$3 WHERE id=$4', [
            name,
            platform,
            arch,
            machineId,
        ]);
    } else if (existing) {
        // A removed machine starts over as personal: nothing of its former sharing or Spaces comes back.
        machineId = existing.id;
        await tx.execute(
            'UPDATE machines SET name=$1, platform=$2, arch=$3, "ownerUserId"=$4, "teamId"=NULL, restricted=0, capabilities=NULL, "revokedAt"=NULL WHERE id=$5',
            [name, platform, arch, owner, machineId]
        );
    } else {
        machineId = crypto.randomUUID();
        await tx.execute(
            'INSERT INTO machines (id, "machineKey", name, "ownerUserId", platform, arch, "createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [machineId, machineKey, name, owner, platform, arch, Date.now()]
        );
    }
    if (body.remoteAccess !== undefined)
        await tx.execute('UPDATE machines SET "controllerRequired"=$1 WHERE id=$2', [
            body.remoteAccess ? 1 : 0,
            machineId,
        ]);
    await dropMachineCredentials(tx, machineId);
    await tx.execute('DELETE FROM pairings WHERE hash=$1', [digest(code)]);
    const credential = await ctx.store.issue(tx, {
        backendId: ctx.store.backendId,
        kind: 'worker',
        machineId,
    });
    if (
        pairing.linkCredentialId &&
        !pairing.linkCredentialId.startsWith('bs:') &&
        (await queryOne(
            tx,
            `SELECT 1 FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash
             WHERE l.id=$1 AND l."userId"=$2 AND (l."expiresAt" IS NULL OR l."expiresAt">$3)`,
            [pairing.linkCredentialId, owner, Date.now()]
        ))
    )
        await tx.execute(
            `INSERT INTO session_metadata (id,name,platform,"machineId","updatedAt") VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,
             "machineId"=excluded."machineId","updatedAt"=excluded."updatedAt"`,
            [pairing.linkCredentialId, name, platform, machineId, Date.now()]
        );
    await new BackendClientTrust(ctx.store).pinAnchor(tx, owner);
    return {
        backendId: ctx.store.backendId,
        machine: { id: machineId, name, ownerUserId: owner, platform, arch },
        credential,
    };
}
