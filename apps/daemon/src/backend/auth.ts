import { randomBytes, timingSafeEqual } from 'node:crypto';

import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { BackendMachines } from './machines';

import type { BackendMachinePlatform, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendStore } from './store';

const secret = () => randomBytes(32).toString('base64url');
/** Letters and digits without 0/O and 1/I: 32 symbols, so a byte modulo 32 is uniform. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
/** Wrong verification codes a desktop authorization tolerates before it is dropped. */
export const DESKTOP_CODE_ATTEMPTS = 5;
/** `XXXX-XXXX`: shown by the desktop, typed in the browser or on another device; never in a URL. */
export function verificationCode(): string {
    const symbols = [...randomBytes(CODE_LENGTH)].map(byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
    return `${symbols.slice(0, 4)}-${symbols.slice(4)}`;
}
/** The typed code without case, spaces or dashes; `undefined` when it cannot be a code. */
export function normalizeVerificationCode(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 32) return undefined;
    const code = value.toUpperCase().replace(/[\s-]/g, '');
    return code.length === CODE_LENGTH && [...code].every(c => CODE_ALPHABET.includes(c)) ? code : undefined;
}
const DAY = 86400000;
const SESSION_TOKEN_PREFIX = 'bs:';
const MAX_SESSION_API_TOKENS = 10;
const MAX_SESSION_CSRF_TOKENS = 10;
const escapeLike = (value: string) => value.replace(/[!%_]/g, '!$&');
let sessionTokenSeq = 0;
interface Session {
    id: string;
    userId: string;
    csrf: string;
    expiresAt: number;
}
interface Desktop {
    id: string;
    hash: string;
    state: string;
    expiresAt: number;
    userId: string | null;
    code: string;
    attempts: number;
    grantHash: string | null;
    grantUserId: string | null;
    deviceName: string | null;
    platform: BackendMachinePlatform | null;
}
const sameDigest = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Verifies a supplied CSRF token against the session's stored digest ring without short-circuiting. */
export function verifySessionCsrf(supplied: string, stored: string): boolean {
    if (!supplied) return false;
    const target = digest(supplied);
    let matched = false;
    for (const candidate of stored.split(',')) {
        if (candidate && sameDigest(target, candidate)) matched = true;
    }
    return matched;
}
const deny = (): never => {
    throw new BackendError('unauthorized');
};
/** The WHATWG form validation pattern for an email address, lowercased; IDN domains arrive in their ASCII form. */
const EMAIL =
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** A lowercase email address, or `undefined` when the value cannot be one. */
export function normalizeEmail(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const email = value.trim().toLowerCase();
    return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}
/** Passwords of 6 to 256 characters, like every other way of setting one. */
export function validPassword(password: unknown): password is string {
    return typeof password === 'string' && password.length >= 6 && password.length <= 256;
}
export const hashPassword = (password: string) =>
    Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
/** A username (letters, digits, `.`, `_`, `-`) or, for sign-in only, a verified email address. */
function passwordInput(login: string, password: string, email = false): string {
    if (typeof login !== 'string' || !validPassword(password)) throw new BackendError('invalid');
    if (email && login.includes('@')) {
        const address = normalizeEmail(login);
        if (!address) throw new BackendError('invalid');
        return address;
    }
    if (!/^[a-z0-9._-]{3,64}$/i.test(login)) throw new BackendError('invalid');
    return login.toLowerCase();
}
/** Password work runs outside transactions; proof consumption revalidates inside the final write. */
export class BackendAuth {
    constructor(readonly store: BackendStore) {}
    private async audit(tx: BackendTransaction, action: string, userId: string | null = null): Promise<void> {
        await tx.execute(`INSERT INTO audit_events (at,actor,action,"userId",detail) VALUES ($1,$2,$3,$4,$5)`, [
            Date.now(),
            JSON.stringify({ kind: 'system' }),
            action,
            userId,
            '{}',
        ]);
    }
    /** Counts attempts in fixed one minute buckets and drops what expired; throws `rate_limited` over a limit. */
    private async reserve(tx: BackendTransaction, buckets: readonly (readonly [string, number])[]): Promise<void> {
        const now = Date.now();
        await tx.execute(`DELETE FROM login_attempts WHERE until<=$1`, [now]);
        await tx.execute(`DELETE FROM browser_sessions WHERE "expiresAt"<=$1`, [now]);
        await tx.execute(
            `DELETE FROM credentials WHERE hash IN (SELECT hash FROM credential_lifecycle WHERE id LIKE 'bs:%' AND "expiresAt" IS NOT NULL AND "expiresAt"<=$1)`,
            [now]
        );
        await tx.execute(`DELETE FROM account_links WHERE "expiresAt"<=$1`, [now]);
        await tx.execute(`DELETE FROM desktop_authorizations WHERE "expiresAt"<=$1`, [now]);
        for (const [key, max] of buckets) {
            await tx.execute(
                `INSERT INTO login_attempts VALUES ($1,1,$2) ON CONFLICT(key) DO UPDATE SET count=login_attempts.count+1`,
                [key, now + 60000]
            );
            const row = (await one(tx, `SELECT count FROM login_attempts WHERE key=$1`, [key])) as {
                count: number;
            };
            if (row.count > max) throw new BackendError('rate_limited');
        }
    }
    /** Returns an outcome so the caller can commit counted failures before rejecting the request. */
    async reserveIn(tx: BackendTransaction, buckets: readonly (readonly [string, number])[]): Promise<boolean> {
        try {
            await this.reserve(tx, buckets);
            return true;
        } catch (error) {
            if (error instanceof BackendError && error.code === 'rate_limited') return false;
            throw error;
        }
    }
    /** Commits the reservation even when it exceeds a limit, so refused attempts keep counting. */
    async reserveAttempts(buckets: readonly (readonly [string, number])[]): Promise<void> {
        let limited = false;
        await this.store.db.write(async tx => {
            try {
                await this.reserve(tx, buckets);
            } catch (error) {
                limited = true;
                if (!(error instanceof BackendError)) throw error;
            }
        });
        if (limited) throw new BackendError('rate_limited');
    }
    async reserveInvitationRegistration(): Promise<void> {
        // Commit the reservation even when it exceeds the limit, just like login's buckets.
        await this.reserveAttempts([['invitation-register', 30]]);
    }
    async setupLink(tx: BackendTransaction, actor: BackendPrincipal, userId: string): Promise<string> {
        this.store.assertAdmin(actor);
        if (!(await this.store.isActiveUser(tx, userId))) deny();
        const token = secret();
        await tx.execute(`DELETE FROM account_links WHERE "userId"=$1`, [userId]);
        await tx.execute(`INSERT INTO account_links VALUES ($1,$2,$3)`, [digest(token), userId, Date.now() + 1800000]);
        await this.audit(tx, 'account.link-issued', userId);
        return token;
    }
    async revokeAll(tx: BackendTransaction, userId: string): Promise<void> {
        await tx.execute(
            `DELETE FROM client_trust_requests WHERE "clientId" IN (SELECT id FROM client_trust WHERE "userId"=$1) OR "issuerId" IN (SELECT id FROM client_trust WHERE "userId"=$1)`,
            [userId]
        );
        await tx.execute(`UPDATE client_trust SET "approvedAt"=NULL,epoch=epoch+1 WHERE "userId"=$1`, [userId]);
        await tx.execute(`DELETE FROM browser_sessions WHERE "userId"=$1`, [userId]);
        await tx.execute(
            tx.dialect === 'postgres'
                ? `DELETE FROM credentials WHERE principal::jsonb->>'kind'='client' AND principal::jsonb->>'userId'=$1`
                : `DELETE FROM credentials WHERE json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=$1`,
            [userId]
        );
        await tx.execute(`DELETE FROM desktop_authorizations WHERE "userId"=$1 OR "grantUserId"=$2`, [userId, userId]);
        // Pending address changes and resets were asked for under the old credentials.
        await tx.execute(`DELETE FROM email_links WHERE "userId"=$1 AND purpose IN ('email','reset')`, [userId]);
        // Provider round trips in flight end too: a link started by an ended session, a sign-in not yet exchanged.
        await tx.execute(`DELETE FROM social_flows WHERE "userId"=$1`, [userId]);
        await tx.execute(`DELETE FROM social_handoffs WHERE "userId"=$1`, [userId]);
        await this.audit(tx, 'account.revoked', userId);
    }
    async setup(token: string, login: string, password: string): Promise<void> {
        login = passwordInput(login, password);
        await this.store.db.read(async tx => {
            const candidate = await one<{ userId: string }>(
                tx,
                `SELECT "userId" FROM account_links WHERE hash=$1 AND "expiresAt">$2`,
                [digest(token), Date.now()]
            );
            if (!candidate || !(await this.store.isActiveUser(tx, candidate.userId))) deny();
        });
        const hash = await hashPassword(password);
        await this.store.db.write(async tx => {
            const link = (await one(tx, `SELECT "userId" FROM account_links WHERE hash=$1 AND "expiresAt">$2`, [
                digest(token),
                Date.now(),
            ])) as { userId: string } | null;
            if (!link || !(await this.store.isActiveUser(tx, link.userId))) return deny();
            const occupied = await one(tx, `SELECT "userId" FROM account_passwords WHERE login=$1 AND "userId"<>$2`, [
                login,
                link.userId,
            ]);
            if (occupied) throw new BackendError('invalid');
            await tx.execute(
                `INSERT INTO account_passwords VALUES ($1,$2,$3) ON CONFLICT("userId") DO UPDATE SET login=excluded.login,password=excluded.password`,
                [link.userId, login, hash]
            );
            await tx.execute(`DELETE FROM account_links WHERE "userId"=$1`, [link.userId]);
            await this.revokeAll(tx, link.userId);
            await this.audit(tx, 'account.password-set', link.userId);
        });
    }
    async login(login: string, password: string, origin: string) {
        login = passwordInput(login, password, true);
        // An email signs in only once verified, whatever its account's own username is.
        const row = await this.store.db.read(
            async tx =>
                await one<{ userId: string; password: string }>(
                    tx,
                    login.includes('@')
                        ? `SELECT p."userId",p.password FROM account_emails e JOIN account_passwords p ON p."userId"=e."userId" WHERE e.email=$1`
                        : `SELECT "userId",password FROM account_passwords WHERE login=$1`,
                    [login]
                )
        );
        await this.reserveAttempts([
            ['global', 100],
            [digest(login), 8],
            ...(row ? [[`account:${row.userId}`, 8] as const] : []),
        ]);
        // Use a real hash computation for missing identities too.
        let valid = false;
        if (row) valid = await Bun.password.verify(password, row.password);
        else await hashPassword(password);
        return (
            (await this.store.db.write(async tx => {
                const current = await one<{ userId: string; password: string }>(
                    tx,
                    login.includes('@')
                        ? `SELECT p."userId",p.password FROM account_emails e JOIN account_passwords p ON p."userId"=e."userId" WHERE e.email=$1`
                        : `SELECT "userId",password FROM account_passwords WHERE login=$1`,
                    [login]
                );
                if (
                    !valid ||
                    !row ||
                    current?.userId !== row.userId ||
                    current?.password !== row.password ||
                    !(await this.store.isActiveUser(tx, row.userId))
                ) {
                    await this.audit(tx, 'account.login-denied');
                    return null;
                }
                return await this.openSession(tx, row.userId, origin);
            })) ?? deny()
        );
    }
    /** Mints an in-memory Bearer token bound to a browser session's lifetime and capped per session. */
    async issueSessionToken(
        tx: BackendTransaction,
        userId: string,
        sessionId: string,
        expiresAt: number
    ): Promise<string> {
        const token = secret();
        const hash = digest(token);
        const seq = String(sessionTokenSeq++).padStart(12, '0');
        const id = `${SESSION_TOKEN_PREFIX}${sessionId}:${String(Date.now()).padStart(16, '0')}-${seq}-${randomBytes(4).toString('hex')}`;
        const principal: BackendPrincipal = { backendId: this.store.backendId, kind: 'client', userId };
        await tx.execute(`INSERT INTO credentials VALUES ($1,$2)`, [hash, JSON.stringify(principal)]);
        await tx.execute(`INSERT INTO credential_lifecycle VALUES ($1,$2,$3,$4)`, [hash, id, userId, expiresAt]);
        const rows = await all<{ hash: string }>(
            tx,
            `SELECT hash FROM credential_lifecycle WHERE "userId"=$1 AND id LIKE $2 ESCAPE '!' AND hash<>$3 ORDER BY id DESC`,
            [userId, `${SESSION_TOKEN_PREFIX}${escapeLike(sessionId)}:%`, hash]
        );
        for (const row of rows.slice(MAX_SESSION_API_TOKENS - 1))
            await tx.execute(`DELETE FROM credentials WHERE hash=$1`, [row.hash]);
        return token;
    }
    /** Rotates a browser session's CSRF token while keeping up to ten recent digests active for concurrent tabs. */
    async rotateSessionCsrf(tx: BackendTransaction, sessionId: string): Promise<string> {
        const lock = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
        const row = (await one(tx, `SELECT csrf FROM browser_sessions WHERE id=$1${lock}`, [sessionId])) as {
            csrf: string;
        } | null;
        if (!row) return deny();
        const csrf = secret();
        const next = [digest(csrf), ...row.csrf.split(',').filter(Boolean)].slice(0, MAX_SESSION_CSRF_TOKENS).join(',');
        await tx.execute(`UPDATE browser_sessions SET csrf=$1 WHERE id=$2`, [next, sessionId]);
        return csrf;
    }
    /** Deletes all browser session Bearer tokens bound to `sessionId`. */
    async revokeSessionTokens(tx: BackendTransaction, userId: string, sessionId: string): Promise<void> {
        await this.store.revokeClientTrust(tx, userId, `browser:${sessionId}`);
        await tx.execute(
            `DELETE FROM credentials WHERE hash IN (SELECT hash FROM credential_lifecycle WHERE "userId"=$1 AND id LIKE $2 ESCAPE '!')`,
            [userId, `${SESSION_TOKEN_PREFIX}${escapeLike(sessionId)}:%`]
        );
    }
    /** A seven-day browser session bound to `origin`; call inside a write transaction that checked the account. */
    async openSession(tx: BackendTransaction, userId: string, origin: string) {
        const token = secret();
        const proof = secret();
        const csrf = secret();
        const id = crypto.randomUUID();
        const expiresAt = Date.now() + 7 * DAY;
        await tx.execute(`INSERT INTO browser_sessions VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
            id,
            digest(token),
            digest(proof),
            digest(csrf),
            userId,
            origin,
            expiresAt,
        ]);
        const apiToken = await this.issueSessionToken(tx, userId, id, expiresAt);
        await this.audit(tx, 'session.created', userId);
        return { id, userId, token, proof, csrf, expiresAt, apiToken };
    }
    /**
     * A browser session needs both the cookie and the proof. Cookies are not port scoped, so every backend on the same
     * host receives them; the proof lives in storage of the exact origin and never leaves it, which keeps a leaked or
     * tossed cookie unusable.
     */
    async session(tx: BackendTransaction, token: string, proof: string, origin: string): Promise<Session> {
        const expired = (await one(
            tx,
            `DELETE FROM browser_sessions WHERE hash=$1 AND proof=$2 AND origin=$3 AND "expiresAt"<=$4 RETURNING id,"userId"`,
            [digest(token), digest(proof), origin, Date.now()]
        )) as { id: string; userId: string } | null;
        if (expired) {
            await this.revokeSessionTokens(tx, expired.userId, expired.id);
            await this.audit(tx, 'session.expired', expired.userId);
        }
        const row = (await one(
            tx,
            `SELECT id,"userId",csrf,"expiresAt" FROM browser_sessions WHERE hash=$1 AND proof=$2 AND origin=$3 AND "expiresAt">$4`,
            [digest(token), digest(proof), origin, Date.now()]
        )) as Session | null;
        if (!row || !(await this.store.isActiveUser(tx, row.userId))) return deny();
        return row;
    }
    /** Derives the requesting identity only from a live, server-issued credential. */
    async clientIdentity(tx: BackendTransaction, userId: string, token: string) {
        const row = await one<{ id: string }>(
            tx,
            `SELECT l.id FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash WHERE l.hash=$1 AND l."userId"=$2 AND (l."expiresAt" IS NULL OR l."expiresAt">$3)`,
            [digest(token), userId, Date.now()]
        );
        if (!row) return deny();
        if (!row.id.startsWith(SESSION_TOKEN_PREFIX)) return { id: row.id, kind: 'desktop' as const };
        const id = row.id.slice(SESSION_TOKEN_PREFIX.length).split(':')[0]!;
        if (
            !(await one(tx, `SELECT id FROM browser_sessions WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3`, [
                id,
                userId,
                Date.now(),
            ]))
        )
            return deny();
        return { id, kind: 'browser' as const };
    }
    async recordSessionActivity(tx: BackendTransaction, id: string, userAgent?: string | null) {
        await tx.execute(
            `INSERT INTO session_metadata (id,"userAgent",name,"updatedAt") VALUES ($1,$2,NULL,$3)
            ON CONFLICT(id) DO UPDATE SET "userAgent"=COALESCE(excluded."userAgent",session_metadata."userAgent"),"updatedAt"=excluded."updatedAt"`,
            [id, userAgent?.slice(0, 512) || null, Date.now()]
        );
    }
    async sessions(tx: BackendTransaction, userId: string, currentId?: string) {
        const rows = await all<{
            id: string;
            expiresAt: number;
            userAgent: string | null;
            name: string | null;
            updatedAt: number | null;
        }>(
            tx,
            `SELECT s.id,s."expiresAt",m."userAgent",m.name,m."updatedAt" FROM browser_sessions s LEFT JOIN session_metadata m ON m.id=s.id WHERE s."userId"=$1 AND s."expiresAt">$2`,
            [userId, Date.now()]
        );
        return rows.map(({ userAgent, name, updatedAt, ...row }) => ({
            ...row,
            current: row.id === currentId,
            ...(userAgent && { userAgent }),
            ...(name && { name }),
            ...(updatedAt !== null && { updatedAt }),
        }));
    }
    /** One transaction preserves the caller and ends every other browser and desktop session. */
    async revokeOthers(tx: BackendTransaction, userId: string, current: { id: string; kind: 'browser' | 'desktop' }) {
        const sessions = await this.sessions(tx, userId);
        for (const session of sessions) {
            if (current.kind !== 'browser' || session.id !== current.id) await this.revoke(tx, userId, session.id);
        }
        const credentials = await this.credentials(tx, userId);
        const revokedMachines: string[] = [];
        for (const credential of credentials) {
            if (current.kind !== 'desktop' || credential.id !== current.id)
                revokedMachines.push(...(await this.revokeCredential(tx, userId, credential.id)));
        }
        await tx.execute(`DELETE FROM desktop_authorizations WHERE "userId"=$1 OR "grantUserId"=$1`, [userId]);
        await tx.execute(`DELETE FROM social_flows WHERE "userId"=$1`, [userId]);
        await tx.execute(`DELETE FROM social_handoffs WHERE "userId"=$1`, [userId]);
        await this.audit(tx, 'account.others-revoked', userId);
        return revokedMachines;
    }
    async revoke(tx: BackendTransaction, userId: string, id: string) {
        await tx.execute(`DELETE FROM browser_sessions WHERE "userId"=$1 AND id=$2`, [userId, id]);
        await this.revokeSessionTokens(tx, userId, id);
        await this.audit(tx, 'session.revoked', userId);
    }
    async revokeToken(tx: BackendTransaction, userId: string, token: string): Promise<string[]> {
        const identity = await this.clientIdentity(tx, userId, token);
        if (identity.kind === 'browser') {
            await this.revoke(tx, userId, identity.id);
            return [];
        }
        return this.revokeCredential(tx, userId, identity.id);
    }
    async credentials(tx: BackendTransaction, userId: string, currentId?: string) {
        const rows = await all<{
            id: string;
            expiresAt: number | null;
            userAgent: string | null;
            name: string | null;
            platform: BackendMachinePlatform | null;
            machineId: string | null;
            updatedAt: number | null;
        }>(
            tx,
            `SELECT l.id,l."expiresAt",m."userAgent",m.name,m.platform,m."machineId",m."updatedAt" FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash LEFT JOIN session_metadata m ON m.id=l.id WHERE l."userId"=$1 AND l.id NOT LIKE 'bs:%' AND (l."expiresAt" IS NULL OR l."expiresAt">$2)`,
            [userId, Date.now()]
        );
        return rows.map(({ userAgent, name, platform, machineId, updatedAt, ...row }) => ({
            ...row,
            current: row.id === currentId,
            ...(userAgent && { userAgent }),
            ...(name && { name }),
            ...(platform && { platform }),
            ...(machineId && { machineId }),
            ...(updatedAt !== null && { updatedAt }),
        }));
    }
    async updateSessionDevice(
        tx: BackendTransaction,
        userId: string,
        id: string,
        device: { deviceName?: string; platform?: BackendMachinePlatform; machineId?: string }
    ): Promise<void> {
        if (
            id.startsWith(SESSION_TOKEN_PREFIX) ||
            !(await one(
                tx,
                `SELECT l.id FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash WHERE l.id=$1 AND l."userId"=$2 AND (l."expiresAt" IS NULL OR l."expiresAt">$3)`,
                [id, userId, Date.now()]
            ))
        )
            throw new BackendError('forbidden');
        if (device.machineId !== undefined) {
            const machine = await one<{ ownerUserId: string }>(
                tx,
                'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                [device.machineId]
            );
            if (!machine || machine.ownerUserId !== userId) throw new BackendError('not_found');
        }
        await tx.execute(
            `INSERT INTO session_metadata (id,name,platform,"machineId","updatedAt") VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name,session_metadata.name),
                platform=COALESCE(excluded.platform,session_metadata.platform),
                "machineId"=COALESCE(excluded."machineId",session_metadata."machineId"),"updatedAt"=excluded."updatedAt"`,
            [id, device.deviceName ?? null, device.platform ?? null, device.machineId ?? null, Date.now()]
        );
    }
    /** Returns machines to disconnect only after the caller commits this transaction. */
    async revokeCredential(tx: BackendTransaction, userId: string, id: string): Promise<string[]> {
        const linked = await one<{ machineId: string | null }>(
            tx,
            `SELECT m."machineId" FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash
             LEFT JOIN session_metadata m ON m.id=l.id
             WHERE l."userId"=$1 AND l.id=$2 AND l.id NOT LIKE 'bs:%'`,
            [userId, id]
        );
        // A foreign or browser credential ID cannot revoke trust or delete metadata.
        if (!linked) return [];
        await this.store.revokeClientTrust(tx, userId, `desktop:${id}`);
        await tx.execute(
            `DELETE FROM credentials WHERE hash IN (SELECT hash FROM credential_lifecycle WHERE "userId"=$1 AND id=$2 AND id NOT LIKE 'bs:%')`,
            [userId, id]
        );
        await tx.execute('DELETE FROM session_metadata WHERE id=$1', [id]);
        await this.audit(tx, 'credential.revoked', userId);
        if (!linked.machineId) return [];
        const active = await one(
            tx,
            `SELECT 1 FROM machines WHERE id=$1 AND "ownerUserId"=$2 AND "revokedAt" IS NULL`,
            [linked.machineId, userId]
        );
        if (!active) return [];
        const remaining = await one(
            tx,
            `SELECT 1 FROM credential_lifecycle l JOIN credentials c ON c.hash=l.hash
             JOIN session_metadata m ON m.id=l.id
             WHERE l."userId"=$1 AND m."machineId"=$2 AND l.id NOT LIKE 'bs:%'
             AND (l."expiresAt" IS NULL OR l."expiresAt">$3)`,
            [userId, linked.machineId, Date.now()]
        );
        if (remaining) return [];
        await new BackendMachines(this.store).revoke(
            tx,
            { backendId: this.store.backendId, kind: 'client', userId },
            linked.machineId
        );
        return [linked.machineId];
    }
    async start(
        tx: BackendTransaction,
        state: string,
        device: { deviceName?: string; platform?: BackendMachinePlatform } = {}
    ) {
        if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new BackendError('invalid');
        const id = crypto.randomUUID();
        const pollSecret = secret();
        const code = verificationCode();
        const expiresAt = Date.now() + 300000;
        {
            await this.reserve(tx, [['desktop-start', 60]]);
            const count = (await one(tx, `SELECT count(*) AS n FROM desktop_authorizations`, [])) as {
                n: number;
            };
            if (count.n >= 1000) throw new BackendError('rate_limited');
            await tx.execute(
                `INSERT INTO desktop_authorizations (id,hash,state,"expiresAt","userId",code,"deviceName",platform) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7)`,
                [
                    id,
                    digest(pollSecret),
                    digest(state),
                    expiresAt,
                    digest(normalizeVerificationCode(code)!),
                    device.deviceName ?? null,
                    device.platform ?? null,
                ]
            );
            await this.audit(tx, 'desktop.started');
        }
        return { id, pollSecret, state, verificationCode: code, expiresAt, backendId: this.store.backendId };
    }
    /**
     * The person typed the code the desktop shows. A wrong code counts against the transaction, and the last allowed one
     * drops it, so a page opened by someone else cannot guess its way in. Every failure answers the same.
     */
    /**
     * The session is already authenticated here, so a request that is gone, a wrong code or missing consent answers 409
     * (`conflict`), never 401: the browser must not take it for a lost session and sign out.
     */
    async authorize(
        tx: BackendTransaction,
        userId: string,
        id: string,
        state: string,
        consent: boolean,
        code: unknown
    ): Promise<boolean> {
        if (!(await this.store.isActiveUser(tx, userId))) deny();
        if (consent !== true) throw new BackendError('conflict');
        const typed = normalizeVerificationCode(code);
        const row = (await one(
            tx,
            `SELECT * FROM desktop_authorizations WHERE id=$1 AND state=$2 AND "expiresAt">$3 AND "userId" IS NULL`,
            [id, digest(state), Date.now()]
        )) as Desktop | null;
        if (!row) return false;
        if (typed !== undefined && sameDigest(digest(typed), row.code)) {
            await tx.execute(`UPDATE desktop_authorizations SET "userId"=$1 WHERE id=$2`, [userId, id]);
            await this.audit(tx, 'desktop.authorized', userId);
            return true;
        }
        if (row.attempts + 1 >= DESKTOP_CODE_ATTEMPTS) {
            await tx.execute(`DELETE FROM desktop_authorizations WHERE id=$1`, [id]);
            await this.audit(tx, 'desktop.cancelled', userId);
        } else await tx.execute(`UPDATE desktop_authorizations SET attempts=attempts+1 WHERE id=$1`, [id]);
        return false;
    }

    /**
     * Issues a one-time loopback grant for the signed-in browser without authorizing the transaction yet. Only the desktop
     * that started it (holding `pollSecret`) can exchange the grant for a credential, so a phishing link sent to a signed-in
     * browser cannot complete authorization for an attacker.
     */
    async grant(tx: BackendTransaction, userId: string, id: string, state: string): Promise<{ grant: string }> {
        if (!(await this.store.isActiveUser(tx, userId))) deny();
        const grant = secret();
        const issued = await (async () => {
            const row = (await one(
                tx,
                `SELECT id FROM desktop_authorizations WHERE id=$1 AND state=$2 AND "expiresAt">$3 AND "userId" IS NULL`,
                [id, digest(state), Date.now()]
            )) as { id: string } | null;
            if (!row) return false;
            await tx.execute(`UPDATE desktop_authorizations SET "grantHash"=$1,"grantUserId"=$2 WHERE id=$3`, [
                digest(grant),
                userId,
                id,
            ]);
            return true;
        })();
        if (!issued) throw new BackendError('conflict');
        return { grant };
    }
    async poll(tx: BackendTransaction, id: string, pollSecret: string, state: string, cancel = false, grant?: unknown) {
        const row = (await one(
            tx,
            `SELECT * FROM desktop_authorizations WHERE id=$1 AND hash=$2 AND state=$3 AND "expiresAt">$4`,
            [id, digest(pollSecret), digest(state), Date.now()]
        )) as Desktop | null;
        if (!row) return deny();
        if (cancel) {
            await tx.execute(`DELETE FROM desktop_authorizations WHERE id=$1`, [id]);
            await this.audit(tx, 'desktop.cancelled', row.userId ?? row.grantUserId);
            return { status: 'cancelled' as const };
        }
        let authorizedUserId = row.userId;
        if (grant !== undefined) {
            if (
                typeof grant !== 'string' ||
                grant.length === 0 ||
                !row.grantHash ||
                !row.grantUserId ||
                !sameDigest(digest(grant), row.grantHash)
            )
                throw new BackendError('conflict');
            authorizedUserId = row.grantUserId;
        }
        if (!authorizedUserId) return { status: 'pending' as const };
        if (!(await this.store.isActiveUser(tx, authorizedUserId))) return deny();
        await tx.execute(`DELETE FROM desktop_authorizations WHERE id=$1`, [id]);
        if (!row.userId) await this.audit(tx, 'desktop.authorized', authorizedUserId);
        const credential = await this.store.issue(tx, {
            backendId: this.store.backendId,
            kind: 'client',
            userId: authorizedUserId,
        });
        const expiresAt = Date.now() + 90 * DAY;
        await tx.execute(`UPDATE credential_lifecycle SET "expiresAt"=$1 WHERE hash=$2`, [
            expiresAt,
            digest(credential.token),
        ]);
        const credentialId = await this.store.credentialId(tx, credential.token);
        if (credentialId)
            await tx.execute(
                `INSERT INTO session_metadata (id,name,platform,"updatedAt") VALUES ($1,$2,$3,$4)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,"updatedAt"=excluded."updatedAt"`,
                [credentialId, row.deviceName, row.platform, Date.now()]
            );
        await this.audit(tx, 'desktop.completed', authorizedUserId);
        return { status: 'complete' as const, backendId: this.store.backendId, state, credential, expiresAt };
    }
}

function checked<Row>(row: Row): Row {
    if (row === null) return row;
    return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === 'bigint' ? databaseNumber(value) : value,
        ])
    ) as Row;
}
async function one<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[] = []
): Promise<Row | null> {
    return checked(await tx.one<Row>(query, bindings));
}
async function all<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[] = []
): Promise<Row[]> {
    return (await tx.all<Row>(query, bindings)).map(checked);
}
