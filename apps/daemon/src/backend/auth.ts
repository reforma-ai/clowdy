import { randomBytes, timingSafeEqual } from 'node:crypto';

import { BackendError, digest } from './store';

import type { BackendPrincipal } from '@clowdy/protocol';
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
}
const sameDigest = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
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
/** All mutations which consume a proof are synchronous SQLite transactions after password hashing. */
export class BackendAuth {
    constructor(readonly store: BackendStore) {}
    private audit(action: string, userId: string | null = null): void {
        this.store.db.run('INSERT INTO audit_events (at,actor,action,userId,detail) VALUES (?,?,?,?,?)', [
            Date.now(),
            JSON.stringify({ kind: 'system' }),
            action,
            userId,
            '{}',
        ]);
    }
    /** Counts attempts in fixed one minute buckets and drops what expired; throws `rate_limited` over a limit. */
    private reserve(buckets: readonly (readonly [string, number])[]): void {
        const now = Date.now();
        this.store.db.run('DELETE FROM login_attempts WHERE until<=?', [now]);
        this.store.db.run('DELETE FROM browser_sessions WHERE expiresAt<=?', [now]);
        this.store.db.run('DELETE FROM account_links WHERE expiresAt<=?', [now]);
        this.store.db.run('DELETE FROM desktop_authorizations WHERE expiresAt<=?', [now]);
        for (const [key, max] of buckets) {
            this.store.db.run(
                'INSERT INTO login_attempts VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1',
                [key, now + 60000]
            );
            const row = this.store.db.query('SELECT count FROM login_attempts WHERE key=?').get(key) as {
                count: number;
            };
            if (row.count > max) throw new BackendError('rate_limited');
        }
    }
    /** Commits the reservation even when it exceeds a limit, so refused attempts keep counting. */
    reserveAttempts(buckets: readonly (readonly [string, number])[]): void {
        let limited = false;
        this.store.db
            .transaction(() => {
                try {
                    this.reserve(buckets);
                } catch (error) {
                    limited = true;
                    if (!(error instanceof BackendError)) throw error;
                }
            })
            .immediate();
        if (limited) throw new BackendError('rate_limited');
    }
    reserveInvitationRegistration(): void {
        // Commit the reservation even when it exceeds the limit, just like login's buckets.
        this.store.db.transaction(() => this.reserve([['invitation-register', 30]])).immediate();
    }
    setupLink(actor: BackendPrincipal, userId: string): string {
        this.store.assertAdmin(actor);
        if (!this.store.isActiveUser(userId)) deny();
        const token = secret();
        this.store.db
            .transaction(() => {
                this.store.db.run('DELETE FROM account_links WHERE userId=?', [userId]);
                this.store.db.run('INSERT INTO account_links VALUES (?,?,?)', [
                    digest(token),
                    userId,
                    Date.now() + 1800000,
                ]);
                this.audit('account.link-issued', userId);
            })
            .immediate();
        return token;
    }
    revokeAll(userId: string): void {
        this.store.db
            .transaction(() => {
                this.store.db.run('DELETE FROM browser_sessions WHERE userId=?', [userId]);
                this.store.db.run(
                    "DELETE FROM credentials WHERE json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=?",
                    [userId]
                );
                this.store.db.run('DELETE FROM desktop_authorizations WHERE userId=? OR grantUserId=?', [
                    userId,
                    userId,
                ]);
                // Pending address changes and resets were asked for under the old credentials.
                this.store.db.run("DELETE FROM email_links WHERE userId=? AND purpose IN ('email','reset')", [userId]);
                // Provider round trips in flight end too: a link started by an ended session, a sign-in not yet exchanged.
                this.store.db.run('DELETE FROM social_flows WHERE userId=?', [userId]);
                this.store.db.run('DELETE FROM social_handoffs WHERE userId=?', [userId]);
                this.audit('account.revoked', userId);
            })
            .immediate();
    }
    async setup(token: string, login: string, password: string): Promise<void> {
        login = passwordInput(login, password);
        const candidate = this.store.db
            .query('SELECT userId FROM account_links WHERE hash=? AND expiresAt>?')
            .get(digest(token), Date.now()) as { userId: string } | null;
        if (!candidate || !this.store.isActiveUser(candidate.userId)) return deny();
        const hash = await hashPassword(password);
        this.store.db
            .transaction(() => {
                const link = this.store.db
                    .query('SELECT userId FROM account_links WHERE hash=? AND expiresAt>?')
                    .get(digest(token), Date.now()) as { userId: string } | null;
                if (!link || !this.store.isActiveUser(link.userId)) return deny();
                const occupied = this.store.db
                    .query('SELECT userId FROM account_passwords WHERE login=? AND userId<>?')
                    .get(login, link.userId);
                if (occupied) throw new BackendError('invalid');
                this.store.db.run(
                    'INSERT INTO account_passwords VALUES (?,?,?) ON CONFLICT(userId) DO UPDATE SET login=excluded.login,password=excluded.password',
                    [link.userId, login, hash]
                );
                this.store.db.run('DELETE FROM account_links WHERE userId=?', [link.userId]);
                this.revokeAll(link.userId);
                this.audit('account.password-set', link.userId);
            })
            .immediate();
    }
    async login(login: string, password: string, origin: string) {
        login = passwordInput(login, password, true);
        // An email signs in only once verified, whatever its account's own username is.
        const row = (
            login.includes('@')
                ? this.store.db
                      .query(
                          'SELECT p.userId,p.password FROM account_emails e JOIN account_passwords p ON p.userId=e.userId WHERE e.email=?'
                      )
                      .get(login)
                : this.store.db.query('SELECT userId,password FROM account_passwords WHERE login=?').get(login)
        ) as { userId: string; password: string } | null;
        // Reserve attempts before asynchronous hashing, including unknown accounts, so unknown logins and
        // existing ones are throttled identically. The global bucket bounds the number of keys; the account's own
        // bucket keeps its username and its email from adding up to twice the guesses.
        this.store.db
            .transaction(() =>
                this.reserve([
                    ['global', 100],
                    [digest(login), 8],
                    ...(row ? [[`account:${row.userId}`, 8] as const] : []),
                ])
            )
            .immediate();
        // Use a real hash computation for missing identities too.
        let valid = false;
        if (row) valid = await Bun.password.verify(password, row.password);
        else await hashPassword(password);
        return (
            this.store.db
                .transaction(() => {
                    const current = this.store.db
                        .query('SELECT password FROM account_passwords WHERE userId=?')
                        .get(row?.userId ?? '') as { password: string } | null;
                    if (!valid || !row || current?.password !== row.password || !this.store.isActiveUser(row.userId)) {
                        this.audit('account.login-denied');
                        return null;
                    }
                    return this.openSession(row.userId, origin);
                })
                .immediate() ?? deny()
        );
    }
    /** A seven-day browser session bound to `origin`; call inside a write transaction that checked the account. */
    openSession(userId: string, origin: string) {
        const token = secret();
        const proof = secret();
        const csrf = secret();
        const id = crypto.randomUUID();
        const expiresAt = Date.now() + 7 * DAY;
        this.store.db.run('INSERT INTO browser_sessions VALUES (?,?,?,?,?,?,?)', [
            id,
            digest(token),
            digest(proof),
            digest(csrf),
            userId,
            origin,
            expiresAt,
        ]);
        this.audit('session.created', userId);
        return { id, userId, token, proof, csrf, expiresAt };
    }
    /**
     * A browser session needs both the cookie and the proof. Cookies are not port scoped, so every backend on the same
     * host receives them; the proof lives in storage of the exact origin and never leaves it, which keeps a leaked or
     * tossed cookie unusable.
     */
    session(token: string, proof: string, origin: string): Session {
        const expired = this.store.db
            .query(
                'DELETE FROM browser_sessions WHERE hash=? AND proof=? AND origin=? AND expiresAt<=? RETURNING userId'
            )
            .get(digest(token), digest(proof), origin, Date.now()) as { userId: string } | null;
        if (expired) this.audit('session.expired', expired.userId);
        const row = this.store.db
            .query(
                'SELECT id,userId,csrf,expiresAt FROM browser_sessions WHERE hash=? AND proof=? AND origin=? AND expiresAt>?'
            )
            .get(digest(token), digest(proof), origin, Date.now()) as Session | null;
        if (!row || !this.store.isActiveUser(row.userId)) return deny();
        return row;
    }
    sessions(userId: string) {
        return this.store.db
            .query('SELECT id,expiresAt FROM browser_sessions WHERE userId=? AND expiresAt>?')
            .all(userId, Date.now());
    }
    revoke(userId: string, id: string) {
        this.store.db.run('DELETE FROM browser_sessions WHERE userId=? AND id=?', [userId, id]);
        this.audit('session.revoked', userId);
    }
    revokeToken(userId: string, token: string): void {
        this.store.db
            .transaction(() => {
                this.store.db.run(
                    "DELETE FROM credentials WHERE hash=? AND json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=?",
                    [digest(token), userId]
                );
                this.audit('credential.revoked', userId);
            })
            .immediate();
    }
    credentials(userId: string) {
        return this.store.db.query('SELECT id,expiresAt FROM credential_lifecycle WHERE userId=?').all(userId);
    }
    revokeCredential(userId: string, id: string) {
        this.store.db.run(
            'DELETE FROM credentials WHERE hash IN (SELECT hash FROM credential_lifecycle WHERE userId=? AND id=?)',
            [userId, id]
        );
        this.audit('credential.revoked', userId);
    }
    start(state: string) {
        if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new BackendError('invalid');
        const id = crypto.randomUUID();
        const pollSecret = secret();
        const code = verificationCode();
        const expiresAt = Date.now() + 300000;
        this.store.db
            .transaction(() => {
                this.reserve([['desktop-start', 60]]);
                const count = this.store.db.query('SELECT count(*) AS n FROM desktop_authorizations').get() as {
                    n: number;
                };
                if (count.n >= 1000) throw new BackendError('rate_limited');
                this.store.db.run(
                    'INSERT INTO desktop_authorizations (id,hash,state,expiresAt,userId,code) VALUES (?,?,?,?,NULL,?)',
                    [id, digest(pollSecret), digest(state), expiresAt, digest(normalizeVerificationCode(code)!)]
                );
                this.audit('desktop.started');
            })
            .immediate();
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
    authorize(userId: string, id: string, state: string, consent: boolean, code: unknown): void {
        if (!this.store.isActiveUser(userId)) deny();
        if (consent !== true) throw new BackendError('conflict');
        const typed = normalizeVerificationCode(code);
        const authorized = this.store.db
            .transaction(() => {
                const row = this.store.db
                    .query(
                        'SELECT * FROM desktop_authorizations WHERE id=? AND state=? AND expiresAt>? AND userId IS NULL'
                    )
                    .get(id, digest(state), Date.now()) as Desktop | null;
                if (!row) return false;
                if (typed !== undefined && sameDigest(digest(typed), row.code)) {
                    this.store.db.run('UPDATE desktop_authorizations SET userId=? WHERE id=?', [userId, id]);
                    this.audit('desktop.authorized', userId);
                    return true;
                }
                if (row.attempts + 1 >= DESKTOP_CODE_ATTEMPTS) {
                    this.store.db.run('DELETE FROM desktop_authorizations WHERE id=?', [id]);
                    this.audit('desktop.cancelled', userId);
                } else this.store.db.run('UPDATE desktop_authorizations SET attempts=attempts+1 WHERE id=?', [id]);
                return false;
            })
            .immediate();
        if (!authorized) throw new BackendError('conflict');
    }
    /**
     * Issues a one-time loopback grant for the signed-in browser without authorizing the transaction yet. Only the desktop
     * that started it (holding `pollSecret`) can exchange the grant for a credential, so a phishing link sent to a signed-in
     * browser cannot complete authorization for an attacker.
     */
    grant(userId: string, id: string, state: string): { grant: string } {
        if (!this.store.isActiveUser(userId)) deny();
        const grant = secret();
        const issued = this.store.db
            .transaction(() => {
                const row = this.store.db
                    .query(
                        'SELECT id FROM desktop_authorizations WHERE id=? AND state=? AND expiresAt>? AND userId IS NULL'
                    )
                    .get(id, digest(state), Date.now()) as { id: string } | null;
                if (!row) return false;
                this.store.db.run('UPDATE desktop_authorizations SET grantHash=?,grantUserId=? WHERE id=?', [
                    digest(grant),
                    userId,
                    id,
                ]);
                return true;
            })
            .immediate();
        if (!issued) throw new BackendError('conflict');
        return { grant };
    }
    poll(id: string, pollSecret: string, state: string, cancel = false, grant?: unknown) {
        return this.store.db
            .transaction(() => {
                const row = this.store.db
                    .query('SELECT * FROM desktop_authorizations WHERE id=? AND hash=? AND state=? AND expiresAt>?')
                    .get(id, digest(pollSecret), digest(state), Date.now()) as Desktop | null;
                if (!row) return deny();
                if (cancel) {
                    this.store.db.run('DELETE FROM desktop_authorizations WHERE id=?', [id]);
                    this.audit('desktop.cancelled', row.userId ?? row.grantUserId);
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
                if (!this.store.isActiveUser(authorizedUserId)) return deny();
                this.store.db.run('DELETE FROM desktop_authorizations WHERE id=?', [id]);
                if (!row.userId) this.audit('desktop.authorized', authorizedUserId);
                const credential = this.store.issue({
                    backendId: this.store.backendId,
                    kind: 'client',
                    userId: authorizedUserId,
                });
                const expiresAt = Date.now() + 90 * DAY;
                this.store.db.run('UPDATE credential_lifecycle SET expiresAt=? WHERE hash=?', [
                    expiresAt,
                    digest(credential.token),
                ]);
                this.audit('desktop.completed', authorizedUserId);
                return { status: 'complete' as const, backendId: this.store.backendId, state, credential, expiresAt };
            })
            .immediate();
    }
}
