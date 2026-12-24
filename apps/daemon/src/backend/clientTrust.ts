import { randomInt } from 'node:crypto';
import * as messages from '@clowdy/i18n/messages';

import { normalizeVerificationCode, verificationCode } from './auth';
import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { renderLetterMessage } from './mailLetter';

import type { BackendClientTrustRequest } from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';

const TTL = 10 * 60_000;
const MAX_MATCH_ATTEMPTS = 5;
const deny = (): never => {
    throw new BackendError('forbidden', 'Client confirmation is required');
};
interface TrustRow {
    id: string;
    userId: string;
    name: string;
    createdAt: number;
    approvedAt: number | null;
    epoch: number;
}
interface RequestRow {
    id: string;
    clientId: string;
    expiresAt: number;
    clientEpoch: number;
    hash: string | null;
    issuerId: string | null;
    issuerEpoch: number | null;
    recovery: number;
    recoveryEmail: string | null;
    matchNumber: string | null;
    matchAttempts: number;
    codeRevision: string | null;
}
type RequestViewRow = Pick<RequestRow, 'id' | 'clientId' | 'expiresAt' | 'matchNumber'> & {
    name: string;
    codeRevision?: string | null;
};

function requestView(row: RequestViewRow, viewerId?: string): BackendClientTrustRequest {
    const { id, clientId, name, expiresAt, matchNumber, codeRevision } = row;
    return {
        id,
        clientId,
        name,
        expiresAt: databaseNumber(expiresAt),
        ...(codeRevision && { codeRevision }),
        ...(matchNumber !== null && { numberMatch: clientId === viewerId ? { number: matchNumber } : {} }),
    };
}

/** Durable identities are derived exclusively from server-issued credentials and live sessions. */
export async function clientIdentity(
    tx: BackendTransaction,
    userId: string,
    credentialId: string | null | undefined
): Promise<string> {
    if (!credentialId) return deny();
    const row = await tx.one(
        `SELECT 1 FROM credential_lifecycle cl JOIN credentials c ON c.hash=cl.hash JOIN users u ON u.id=cl."userId" WHERE cl.id=$1 AND cl."userId"=$2 AND u."disabledAt" IS NULL AND (cl."expiresAt" IS NULL OR cl."expiresAt">$3)`,
        [credentialId, userId, Date.now()]
    );
    if (!row) return deny();
    if (credentialId.startsWith('bs:')) {
        const sessionId = credentialId.split(':')[1];
        if (
            !sessionId ||
            !(await tx.one(`SELECT 1 FROM browser_sessions WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3`, [
                sessionId,
                userId,
                Date.now(),
            ]))
        )
            return deny();
        return `browser:${sessionId}`;
    }
    return `desktop:${credentialId}`;
}
export async function clientTrustEpoch(
    tx: BackendTransaction,
    userId: string,
    credentialId: string | null | undefined
): Promise<number> {
    const id = await clientIdentity(tx, userId, credentialId);
    const row = await tx.one<{ epoch: number }>(
        `SELECT epoch FROM client_trust WHERE id=$1 AND "userId"=$2 AND "approvedAt" IS NOT NULL`,
        [id, userId]
    );
    return row ? databaseNumber(row.epoch) : -1;
}
export async function clientTrustApproved(
    tx: BackendTransaction,
    userId: string,
    credentialId: string | null | undefined
): Promise<boolean> {
    try {
        return (await clientTrustEpoch(tx, userId, credentialId)) >= 0;
    } catch (error) {
        if (error instanceof BackendError) return false;
        throw error;
    }
}
/** A previously approved client must still have an actual account session. */
async function liveIdentity(tx: BackendTransaction, userId: string, id: string): Promise<boolean> {
    if (id.startsWith('browser:'))
        return !!(await tx.one(`SELECT 1 FROM browser_sessions WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3`, [
            id.slice(8),
            userId,
            Date.now(),
        ]));
    if (id.startsWith('desktop:')) {
        try {
            await clientIdentity(tx, userId, id.slice(8));
            return true;
        } catch (error) {
            if (error instanceof BackendError) return false;
            throw error;
        }
    }
    return false;
}
export class BackendClientTrust {
    constructor(readonly store: BackendStore) {}
    static approved = clientTrustApproved;
    static epoch = clientTrustEpoch;
    private async current(tx: BackendTransaction, userId: string, credentialId: string | null) {
        return await clientIdentity(tx, userId, credentialId);
    }
    async status(tx: BackendTransaction, userId: string, credentialId: string | null) {
        const id = await this.current(tx, userId, credentialId);
        const current = await tx.one<TrustRow>(`SELECT * FROM client_trust WHERE id=$1 AND "userId"=$2`, [id, userId]);
        const trusted = current?.approvedAt != null;
        const requestRows = await tx.all<RequestViewRow>(
            `SELECT r.id,r."clientId",c.name,r."expiresAt",r."matchNumber",r."codeRevision"
             FROM client_trust_requests r JOIN client_trust c ON c.id=r."clientId"
             WHERE c."userId"=$1 AND r."expiresAt">$2 AND ($3=1 OR c.id=$4)
             AND r."clientEpoch"=c.epoch AND c."approvedAt" IS NULL`,
            [userId, Date.now(), trusted ? 1 : 0, id]
        );
        const allClients = trusted
            ? await tx.all<{ id: string } & Record<string, unknown>>(
                  `SELECT id,name,"createdAt","approvedAt",epoch FROM client_trust WHERE "userId"=$1 AND "approvedAt" IS NOT NULL`,
                  [userId]
              )
            : [];
        const requests = requestRows.map(row => requestView(row, id));
        const clients = [];
        for (const client of allClients)
            if (await liveIdentity(tx, userId, client.id))
                clients.push({
                    ...client,
                    createdAt: databaseNumber(client.createdAt as number),
                    approvedAt: databaseNumber(client.approvedAt as number),
                    epoch: databaseNumber(client.epoch as number),
                });
        const bootstrapMachineId =
            !trusted && id.startsWith('desktop:') ? await this.firstDesktopAnchor(tx, userId) : undefined;
        return { id, trusted, requests, clients, ...(bootstrapMachineId && { bootstrapMachineId }) };
    }
    async request(
        tx: BackendTransaction,
        userId: string,
        credentialId: string | null,
        body: { name?: unknown; numberMatch?: unknown } = {}
    ) {
        if (body.numberMatch !== undefined && typeof body.numberMatch !== 'boolean') throw new BackendError('invalid');
        const id = await this.current(tx, userId, credentialId);
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : 'Client';
        await tx.execute(
            `INSERT INTO client_trust (id,"userId",name,"createdAt",epoch) VALUES ($1,$2,$3,$4,0) ON CONFLICT(id) DO NOTHING`,
            [id, userId, name || 'Client', Date.now()]
        );
        const current = (await tx.one<TrustRow>(`SELECT * FROM client_trust WHERE id=$1`, [id]))!;
        if (current.approvedAt != null) throw new BackendError('conflict', 'This client is already trusted');
        const existing = await tx.one<RequestRow>(
            `SELECT * FROM client_trust_requests WHERE "clientId"=$1 AND "expiresAt">$2`,
            [id, Date.now()]
        );
        // A matching request keeps its number until it expires or the requester explicitly switches to a code.
        // Keep an already-issued transferable code valid if the requester upgraded clients mid-confirmation.
        const startMatching =
            body.numberMatch === true &&
            existing?.matchNumber == null &&
            existing?.hash == null &&
            (await this.hasLiveTrusted(tx, userId));
        const switchToCode = body.numberMatch === false && existing?.matchNumber != null;
        if (existing && !startMatching && !switchToCode) return requestView({ ...existing, name: current.name }, id);

        await tx.execute(`DELETE FROM client_trust_requests WHERE "clientId"=$1`, [id]);
        const requestId = crypto.randomUUID(),
            expiresAt = Date.now() + TTL;
        const matchNumber = startMatching ? String(randomInt(1000)).padStart(3, '0') : null;
        await tx.execute(
            `INSERT INTO client_trust_requests (id,"clientId","expiresAt","clientEpoch","matchNumber")
             VALUES ($1,$2,$3,$4,$5)`,
            [requestId, id, expiresAt, current.epoch, matchNumber]
        );
        return requestView({ id: requestId, clientId: id, name: current.name, expiresAt, matchNumber }, id);
    }
    private async pending(tx: BackendTransaction, userId: string, requestId: unknown) {
        if (typeof requestId !== 'string') throw new BackendError('invalid');
        const row = await tx.one<RequestRow>(
            `SELECT r.* FROM client_trust_requests r JOIN client_trust c ON c.id=r."clientId" WHERE r.id=$1 AND c."userId"=$2 AND r."expiresAt">$3 AND r."clientEpoch"=c.epoch AND c."approvedAt" IS NULL`,
            [requestId, userId, Date.now()]
        );
        if (!row) throw new BackendError('conflict', 'The confirmation request is invalid or expired');
        return row;
    }
    private async issue(
        tx: BackendTransaction,
        row: RequestRow,
        issuerId: string | null,
        issuerEpoch: number | null,
        options: { recovery?: boolean; ifUnissued?: boolean } = {}
    ) {
        if (row.matchNumber !== null) throw new BackendError('conflict', 'The requesting client must switch to a code');
        const code = verificationCode();
        const codeRevision = crypto.randomUUID();
        const updated = await tx.execute(
            `UPDATE client_trust_requests SET hash=$1,"issuerId"=$2,"issuerEpoch"=$3,recovery=$4,"codeRevision"=$5
             WHERE id=$6 AND ($7 = 0 OR hash IS NULL)`,
            [
                digest(normalizeVerificationCode(code)!),
                issuerId,
                issuerEpoch,
                options.recovery ? 1 : 0,
                codeRevision,
                row.id,
                options.ifUnissued ? 1 : 0,
            ]
        );
        if (!updated)
            throw new BackendError('conflict', 'The confirmation request already has a code or is no longer active');
        return { code, expiresAt: databaseNumber(row.expiresAt), codeRevision };
    }
    async code(
        tx: BackendTransaction,
        userId: string,
        credentialId: string | null,
        requestId: unknown,
        ifUnissued?: boolean
    ) {
        const issuerId = await this.current(tx, userId, credentialId),
            epoch = await clientTrustEpoch(tx, userId, credentialId);
        if (epoch < 0) return deny();
        return await this.issue(tx, await this.pending(tx, userId, requestId), issuerId, epoch, { ifUnissued });
    }
    /** Called only with the actual bearer secret of an enrolled worker, never a member credential or client-supplied host ID. */
    async physicalRequests(tx: BackendTransaction, workerToken: string) {
        const actor = await this.store.authenticate(tx, workerToken);
        if (actor.kind !== 'worker') return deny();
        const machine = await tx.one<{ ownerUserId: string }>(
            `SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL`,
            [actor.machineId]
        );
        if (!machine) return { requests: [] };
        const anchor = await tx.one<{ machineId: string; credentialHash: string | null }>(
            `SELECT "machineId","credentialHash" FROM client_trust_anchors WHERE "userId"=$1`,
            [machine.ownerUserId]
        );
        if (
            anchor?.machineId !== actor.machineId ||
            anchor.credentialHash !== digest(workerToken) ||
            (await this.hasLiveTrusted(tx, machine.ownerUserId))
        )
            return { requests: [] };
        const rows = await tx.all<RequestViewRow>(
            `SELECT r.id,r."clientId",c.name,r."expiresAt",r."codeRevision",r."matchNumber" FROM client_trust_requests r
             JOIN client_trust c ON c.id=r."clientId" WHERE c."userId"=$1 AND r."expiresAt">$2
             AND r."clientEpoch"=c.epoch AND c."approvedAt" IS NULL AND r."matchNumber" IS NULL`,
            [machine.ownerUserId, Date.now()]
        );
        return { available: true, requests: rows.map(row => requestView(row)) };
    }
    async physicalCode(tx: BackendTransaction, workerToken: string, requestId: unknown, ifUnissued?: boolean) {
        const actor = await this.store.authenticate(tx, workerToken);
        if (actor.kind !== 'worker') return deny();
        const machine = await tx.one<{ ownerUserId: string }>(
            `SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL`,
            [actor.machineId]
        );
        if (!machine) return deny();
        await this.pinAnchor(tx, machine.ownerUserId);
        const anchor = await tx.one<{ machineId: string; credentialHash: string | null }>(
            `SELECT "machineId","credentialHash" FROM client_trust_anchors WHERE "userId"=$1`,
            [machine.ownerUserId]
        );
        if (
            anchor?.machineId !== actor.machineId ||
            anchor.credentialHash !== digest(workerToken) ||
            (await this.hasLiveTrusted(tx, machine.ownerUserId))
        )
            return deny();
        return await this.issue(
            tx,
            await this.pending(tx, machine.ownerUserId, requestId),
            `worker:${actor.machineId}:${digest(workerToken)}`,
            null,
            { ifUnissued }
        );
    }
    private async firstDesktopAnchor(tx: BackendTransaction, userId: string) {
        const row = await tx.one<{ machineId: string }>(
            `SELECT a."machineId" FROM client_trust_anchors a JOIN machines m ON m.id=a."machineId"
             JOIN credentials c ON c.hash=a."credentialHash" WHERE a."userId"=$1 AND m."ownerUserId"=$1
             AND m."revokedAt" IS NULL AND NOT EXISTS (
                 SELECT 1 FROM client_trust WHERE "userId"=$1 AND ("approvedAt" IS NOT NULL OR epoch>0)
             )`,
            [userId]
        );
        return row?.machineId;
    }
    /** Require both credentials in the same transaction. A revoked client must confirm explicitly again. */
    async confirmLocalDesktop(tx: BackendTransaction, workerToken: string, desktopToken: unknown, name: unknown) {
        if (typeof desktopToken !== 'string' || desktopToken.length > 512) return deny();
        const worker = await this.store.authenticate(tx, workerToken);
        const desktop = await this.store.authenticate(tx, desktopToken);
        if (worker.kind !== 'worker' || desktop.kind !== 'client') return deny();
        const credentialId = await this.store.credentialId(tx, desktopToken);
        const id = await this.current(tx, desktop.userId, credentialId);
        const anchor = await tx.one(
            `SELECT 1 FROM client_trust_anchors WHERE "userId"=$1 AND "machineId"=$2 AND "credentialHash"=$3`,
            [desktop.userId, worker.machineId, digest(workerToken)]
        );
        if (!id.startsWith('desktop:') || !anchor) return deny();
        if (await clientTrustApproved(tx, desktop.userId, credentialId)) return { confirmed: true };
        if ((await this.firstDesktopAnchor(tx, desktop.userId)) !== worker.machineId) return { confirmed: false };

        const request = await this.request(tx, desktop.userId, credentialId, { name });
        await this.approve(tx, id, request.id);
        return { confirmed: true };
    }
    private async hasLiveTrusted(tx: BackendTransaction, userId: string) {
        const rows = await tx.all<{ id: string }>(
            `SELECT id FROM client_trust WHERE "userId"=$1 AND "approvedAt" IS NOT NULL`,
            [userId]
        );
        for (const row of rows) if (await liveIdentity(tx, userId, row.id)) return true;
        return false;
    }
    async pinAnchor(tx: BackendTransaction, userId: string) {
        const kind = tx.dialect === 'postgres' ? "(c.principal::jsonb->>'kind')" : "json_extract(c.principal,'$.kind')";
        const machine =
            tx.dialect === 'postgres'
                ? "(c.principal::jsonb->>'machineId')"
                : "json_extract(c.principal,'$.machineId')";
        await tx.execute(
            `INSERT INTO client_trust_anchors ("userId","machineId","credentialHash") SELECT m."ownerUserId",m.id,(SELECT c.hash FROM credentials c WHERE ${kind}='worker' AND ${machine}=m.id ORDER BY c.hash LIMIT 1) FROM machines m WHERE m."ownerUserId"=$1 AND m."revokedAt" IS NULL AND EXISTS (SELECT 1 FROM credentials c WHERE ${kind}='worker' AND ${machine}=m.id) ORDER BY m."createdAt",m.id LIMIT 1 ON CONFLICT("userId") DO NOTHING`,
            [userId]
        );
    }
    /** Returns mail material; callers send through BackendMailer after committing, and never return the code over HTTP. */
    async recovery(
        tx: BackendTransaction,
        userId: string,
        credentialId: string | null,
        requestId: unknown,
        publicOrigin?: string
    ) {
        const id = await this.current(tx, userId, credentialId),
            row = await this.pending(tx, userId, requestId);
        if (row.clientId !== id) return deny();
        const email = await tx.one<{ email: string }>(`SELECT email FROM account_emails WHERE "userId"=$1`, [userId]);
        if (!email) throw new BackendError('conflict', 'A verified email address is required');
        const result = await this.issue(tx, row, null, null, { recovery: true });
        await tx.execute(`UPDATE client_trust_requests SET "recoveryEmail"=$1 WHERE id=$2`, [email.email, row.id]);
        const locale = (await this.store.preferredLocale(tx, userId)) ?? 'en';
        const message = renderLetterMessage(
            email.email,
            `Enter ${result.code} in the signed-in client that requested remote access. This code expires in 10 minutes.`,
            {
                subject: messages.emails_trust_recovery_subject({}, { locale }),
                headline: messages.emails_trust_recovery_headline({}, { locale }),
                lead: messages.emails_trust_recovery_lead({}, { locale }),
                code: result.code,
                note: messages.emails_trust_recovery_note({}, { locale }),
            },
            publicOrigin,
            locale
        );
        return { ...message, expiresAt: result.expiresAt };
    }
    /** Invalid codes return false so the route can commit a limiter reservation before rejecting. */
    async confirm(
        tx: BackendTransaction,
        userId: string,
        credentialId: string | null,
        requestId: unknown,
        code: unknown
    ) {
        const id = await this.current(tx, userId, credentialId),
            row = await this.pending(tx, userId, requestId);
        const normalized = normalizeVerificationCode(code);
        if (row.clientId !== id || row.matchNumber !== null || !normalized || row.hash !== digest(normalized))
            return false;
        if (row.issuerId?.startsWith('worker:')) {
            const [machineId, credentialHash] = row.issuerId.slice(7).split(':');
            if (await this.hasLiveTrusted(tx, userId)) return false;
            if (
                !(await tx.one(
                    `SELECT 1 FROM machines m JOIN client_trust_anchors a ON a."machineId"=m.id AND a."userId"=m."ownerUserId" JOIN credentials c ON c.hash=a."credentialHash" WHERE m.id=$1 AND m."ownerUserId"=$2 AND a."credentialHash"=$3 AND m."revokedAt" IS NULL`,
                    [machineId, userId, credentialHash ?? null]
                ))
            )
                return false;
        } else if (row.issuerId) {
            if (!(await liveIdentity(tx, userId, row.issuerId))) return false;
            if (
                !(await tx.one(
                    `SELECT 1 FROM client_trust WHERE id=$1 AND "userId"=$2 AND "approvedAt" IS NOT NULL AND epoch=$3`,
                    [row.issuerId, userId, row.issuerEpoch]
                ))
            )
                return false;
        } else if (
            !row.recovery ||
            !(await tx.one(`SELECT 1 FROM account_emails WHERE "userId"=$1 AND email=$2`, [userId, row.recoveryEmail]))
        )
            return false;
        if (row.recovery) {
            await tx.execute(`DELETE FROM client_trust_anchors WHERE "userId"=$1`, [userId]);
            await this.pinAnchor(tx, userId);
        }
        await this.approve(tx, id, row.id);
        return true;
    }
    /** Wrong-number results are returned so the attempt count commits before sending an error. */
    async approveNumber(
        tx: BackendTransaction,
        userId: string,
        credentialId: string | null,
        requestId: unknown,
        number: unknown
    ): Promise<true | 'invalid' | 'rate_limited'> {
        const id = await this.current(tx, userId, credentialId);
        if (!(await clientTrustApproved(tx, userId, credentialId))) return deny();
        if (typeof number !== 'string' || number.length !== 3 || !/^\d{3}$/.test(number))
            throw new BackendError('invalid');
        const row = await this.pending(tx, userId, requestId);
        if (row.clientId === id) return deny();
        if (row.matchNumber === null || !(await liveIdentity(tx, userId, row.clientId)))
            throw new BackendError('conflict', 'The confirmation request is invalid or expired');
        if (databaseNumber(row.matchAttempts) >= MAX_MATCH_ATTEMPTS) return 'rate_limited';
        if (row.matchNumber !== number) {
            await tx.execute('UPDATE client_trust_requests SET "matchAttempts"="matchAttempts"+1 WHERE id=$1', [
                row.id,
            ]);
            return 'invalid';
        }
        await this.approve(tx, row.clientId, row.id);
        return true;
    }
    private async approve(tx: BackendTransaction, id: string, requestId: string) {
        await tx.execute(`DELETE FROM client_trust_requests WHERE id=$1`, [requestId]);
        await tx.execute(`UPDATE client_trust SET "approvedAt"=$1 WHERE id=$2`, [Date.now(), id]);
    }
    async revoke(tx: BackendTransaction, userId: string, credentialId: string | null, targetId: unknown) {
        const id = await this.current(tx, userId, credentialId);
        if (typeof targetId !== 'string') throw new BackendError('invalid');
        if (id !== targetId && !(await clientTrustApproved(tx, userId, credentialId))) return deny();
        await this.store.revokeClientTrust(tx, userId, targetId);
    }
}
