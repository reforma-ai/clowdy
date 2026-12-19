import { randomBytes, randomInt } from 'node:crypto';
import * as messages from '@clowdy/i18n/messages';

import { hashPassword, normalizeEmail, validPassword } from './auth';
import { databaseNumber } from './database';
import { type MailLocale } from './locale';
import { renderLetterHtml } from './mailLetter';
import { backendAuthMode, SOCIAL_PROVIDERS } from './publicAuthConfig';
import { allocateOrganizationRoute, BackendError, digest, nameOf } from './store';

import type { BackendAuthCapabilities, BackendBrowserAccount, BackendBrowserOrganization } from '@clowdy/protocol';
import type { BackendAuth } from './auth';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendMailer, BackendMailMessage } from './mail';
import type { BackendLetter } from './mailLetter';
import type { BackendPublicAuthConfig } from './publicAuthConfig';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Link lifetimes: a registration or address confirmation lasts a day, a password reset half an hour. */
const LIFETIME = { register: DAY, email: DAY, reset: 30 * MINUTE, notice: DAY } as const;
/** Mails to one address: at most this many live links of a kind, at least a minute apart. Extra requests send nothing. */
const LINKS_PER_ADDRESS = 5;
/** Mails the backend sends a minute; over it, requests answer the same and send nothing. */
const MAILS_PER_MINUTE = 300;
/** Organizations one account may create for itself. */
export const OWN_ORGANIZATION_LIMIT = 10;

type Purpose = keyof typeof LIFETIME;
interface Link {
    email: string;
    userId: string | null;
    expiresAt: number;
}
const invalid = (): never => {
    throw new BackendError('invalid');
};
const gone = (): never => {
    throw new BackendError('conflict');
};

/**
 * Public accounts of a hosted backend: registration with a verified email, password recovery by email, an address for an
 * existing account, and Organizations an account creates for itself. Every flow is off unless configured, and email flows
 * answer only at the configured public origin. Requests that name an address answer the same whether or not it has an
 * account; only the mailbox learns more.
 */
export class BackendPublicAccounts {
    private readonly deliveries = new Set<Promise<void>>();
    constructor(
        readonly auth: BackendAuth,
        readonly config: BackendPublicAuthConfig,
        private readonly mailer?: BackendMailer
    ) {}
    private get db() {
        return this.auth.store.db;
    }
    private atPublicOrigin(origin: string) {
        return !!this.config.publicOrigin && origin === this.config.publicOrigin;
    }
    capabilities(origin: string): BackendAuthCapabilities {
        const mode = backendAuthMode(this.config);
        const here = mode !== 'token' && this.atPublicOrigin(origin);
        const mail = here && !!this.mailer;
        const registration = mail && mode === 'public';
        const providers = here ? SOCIAL_PROVIDERS.filter(id => this.config.social?.[id]) : [];
        const socialRegistration = here && mode === 'public' && providers.length > 0;
        return {
            mode,
            backendId: this.auth.store.backendId,
            publicOrigin: this.config.publicOrigin ?? null,
            registration,
            passwordRecovery: mail,
            emailVerification: mail,
            // Public signup, by mail or from a provider: verified accounts may make their own Organizations.
            organizationCreation: registration || socialRegistration,
            providers,
            socialRegistration,
        };
    }
    /** A flow that is off answers as an unknown route. */
    private require(origin: string, feature: 'mail' | 'registration' | 'organizations'): BackendMailer {
        const capabilities = this.capabilities(origin);
        const on =
            feature === 'mail'
                ? capabilities.passwordRecovery
                : feature === 'registration'
                  ? capabilities.registration
                  : capabilities.organizationCreation;
        if (!on) throw new BackendError('not_found');
        return this.mailer!;
    }
    /** Settles once every mail started so far was handed over or failed; for tests and orderly shutdown. */
    async idle(): Promise<void> {
        while (this.deliveries.size) await Promise.all(this.deliveries);
    }
    /** Mail goes out after the answer, so its time and its failure reveal nothing to the caller. */
    private send(mailer: BackendMailer, message: BackendMailMessage): void {
        const delivery = mailer
            .send(message)
            .catch(error =>
                // The SMTP reply code says what went wrong without carrying the message or a credential.
                console.error(
                    'Backend mail failed',
                    error instanceof Error ? error.name : 'unknown',
                    (error as { responseCode?: unknown })?.responseCode ?? ''
                )
            )
            .finally(() => this.deliveries.delete(delivery));
        this.deliveries.add(delivery);
    }
    /** Preserve the English plain-text copy and build the translated alternatives from the letter. */
    private letter(to: string, englishText: string, letter: BackendLetter, locale: MailLocale): BackendMailMessage {
        const text =
            locale === 'en'
                ? englishText
                : [letter.headline, letter.lead, letter.code, letter.action?.url, letter.note]
                      .filter(Boolean)
                      .join('\n\n');
        return { to, subject: letter.subject, text, html: renderLetterHtml(letter, this.config.publicOrigin!, locale) };
    }
    private link(purpose: Purpose, token: string) {
        const path = purpose === 'register' ? '/signup' : purpose === 'reset' ? '/reset-password' : '/login';
        return `${this.config.publicOrigin}${path}#${purpose}=${token}`;
    }
    /**
     * Inside a write transaction: a new one-time link, or `undefined` when the address had enough mail for now or the
     * backend sent its share for this minute. Address-change links count per account, so one account cannot use up an
     * address another account asks for.
     */
    private async issue(
        tx: BackendTransaction,
        purpose: Purpose,
        email: string,
        userId: string | null
    ): Promise<string | undefined> {
        const now = Date.now();
        await tx.execute('DELETE FROM email_links WHERE "expiresAt"<=$1', [now]);
        const kinds = purpose === 'register' || purpose === 'notice' ? ['register', 'notice'] : [purpose];
        const recent = (await one(
            tx,
            `SELECT count(*) AS n, max("createdAt") AS last FROM email_links WHERE email=$1 AND purpose IN (${kinds.map((_, i) => `$${i + 2}`).join(',')})${purpose === 'email' ? ` AND "userId"=$${kinds.length + 2}` : ''}`,
            [email, ...kinds, ...(purpose === 'email' ? [userId] : [])]
        )) as { n: number; last: number | null };
        if (recent.n >= LINKS_PER_ADDRESS || (recent.last !== null && recent.last > now - MINUTE)) return undefined;
        if (!(await this.auth.reserveIn(tx, [['mail-global', MAILS_PER_MINUTE]]))) {
            console.warn('Backend mail limit reached: a mail was not sent');
            return undefined;
        }
        const token = randomBytes(32).toString('base64url');
        await tx.execute('INSERT INTO email_links VALUES ($1,$2,$3,$4,$5,$6)', [
            digest(token),
            purpose,
            email,
            userId,
            now,
            now + LIFETIME[purpose],
        ]);
        return token;
    }
    private async find(tx: BackendTransaction, purpose: Purpose, token: unknown): Promise<Link | null> {
        if (typeof token !== 'string' || token.length > 128) return invalid();
        return (await one(
            tx,
            'SELECT email,"userId","expiresAt" FROM email_links WHERE hash=$1 AND purpose=$2 AND "expiresAt">$3',
            [digest(token), purpose, Date.now()]
        )) as Link | null;
    }
    private address(email: unknown): string {
        return normalizeEmail(email) ?? invalid();
    }
    private async ownerOf(tx: BackendTransaction, email: string) {
        return (await one(tx, 'SELECT "userId" FROM account_emails WHERE email=$1', [email])) as {
            userId: string;
        } | null;
    }
    private actor(userId: string) {
        return { kind: 'client' as const, backendId: this.auth.store.backendId, userId };
    }

    async startSignup(origin: string, email: unknown, name: unknown, password: unknown, locale: MailLocale = 'en') {
        const mailer = this.require(origin, 'registration');
        const address = this.address(email);
        const display = nameOf(name as string);
        if (!validPassword(password)) return invalid();
        await this.auth.reserveAttempts([['public-register', 30]]);
        const hash = await hashPassword(password);
        const binder = randomBytes(32).toString('base64url');
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const now = Date.now();
        const issued = await this.db.write(async tx => {
            await tx.execute('DELETE FROM pending_signups WHERE "expiresAt"<=$1', [now]);
            // Reuse durable address and global mail limits, without reserving an account or address.
            if (!(await this.issue(tx, 'notice', address, null))) return false;
            await tx.execute(
                'INSERT INTO pending_signups (binder,email,name,password,code,"expiresAt","sentAt",attempts,sends,preferred_locale) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
                [digest(binder), address, display, hash, digest(binder + code), now + 15 * MINUTE, now, 0, 1, locale]
            );
        });
        if (issued === false) throw new BackendError('rate_limited');
        if (!(await this.db.read(tx => this.ownerOf(tx, address))))
            this.send(
                mailer,
                this.letter(
                    address,
                    `Your verification code is ${code}\n\nIt expires in 15 minutes. If you did not request it, ignore this email.`,
                    {
                        subject: messages.emails_c87378e33dc9({}, { locale }),
                        headline: messages.emails_0d1fe19967e2({}, { locale }),
                        lead: messages.emails_e8f83ed113e6({}, { locale }),
                        code,
                        note: messages.emails_ff966f98e783({}, { locale }),
                    },
                    locale
                )
            );
        return { binder };
    }
    async resendSignup(origin: string, binder: string, locale?: MailLocale) {
        const mailer = this.require(origin, 'registration');
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const row = await this.db.write(async tx => {
            const pending = await this.pendingSignup(tx, binder);
            if (!pending) return gone();
            if (pending.sends >= 5 || pending.sentAt > Date.now() - MINUTE) throw new BackendError('rate_limited');
            if (!(await this.issue(tx, 'notice', pending.email, null))) return null;
            await tx.execute('UPDATE pending_signups SET code=$1,"sentAt"=$2,sends=sends+1 WHERE binder=$3', [
                digest(binder + code),
                Date.now(),
                digest(binder),
            ]);
            return pending;
        });
        if (!row) throw new BackendError('rate_limited');
        locale ??= row.preferred_locale ?? 'en';
        if (!(await this.db.read(tx => this.ownerOf(tx, row.email))))
            this.send(
                mailer,
                this.letter(
                    row.email,
                    `Your verification code is ${code}\n\nUse it before your signup expires. If you did not request it, ignore this email.`,
                    {
                        subject: messages.emails_c87378e33dc9({}, { locale }),
                        headline: messages.emails_0d1fe19967e2({}, { locale }),
                        lead: messages.emails_ede22519cc00({}, { locale }),
                        code,
                        note: messages.emails_a8f6b3470e13({}, { locale }),
                    },
                    locale
                )
            );
        return { ok: true };
    }
    private async pendingSignup(tx: BackendTransaction, binder: string) {
        return (await one(tx, 'SELECT * FROM pending_signups WHERE binder=$1 AND "expiresAt">$2 AND attempts<5', [
            digest(binder),
            Date.now(),
        ])) as {
            email: string;
            name: string;
            password: string;
            code: string;
            preferred_locale: MailLocale | null;
            sends: number;
            sentAt: number;
        } | null;
    }
    async verifySignup(origin: string, binder: string, code: unknown, locale?: MailLocale) {
        this.require(origin, 'registration');
        const result = await this.db.write(async tx => {
            const pending = await this.pendingSignup(tx, binder);
            if (!pending) return null;
            await tx.execute('UPDATE pending_signups SET attempts=attempts+1 WHERE binder=$1', [digest(binder)]);
            if (typeof code !== 'string' || !/^\d{6}$/.test(code) || digest(binder + code) !== pending.code)
                return null;
            if (
                (await this.ownerOf(tx, pending.email)) ||
                (await one(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [pending.email]))
            )
                return null;
            const userId = crypto.randomUUID();
            await tx.execute('INSERT INTO users (id,name,preferred_locale) VALUES ($1,$2,$3)', [
                userId,
                pending.name,
                locale ?? pending.preferred_locale ?? null,
            ]);
            await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [
                userId,
                pending.email,
                pending.password,
            ]);
            await tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [userId, pending.email, Date.now()]);
            await tx.execute('DELETE FROM pending_signups WHERE email=$1', [pending.email]);
            await tx.execute("DELETE FROM email_links WHERE email=$1 AND purpose='register'", [pending.email]);
            await this.auth.store.ensurePersonalOrganization(tx, userId);
            await this.auth.store.audit(tx, this.actor(userId), 'user.created', null, userId);
            await this.auth.store.audit(tx, this.actor(userId), 'account.email-verified', null, userId);
            return await this.auth.openSession(tx, userId, origin);
        });
        if (!result) return gone();
        return result;
    }

    async register(origin: string, email: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        const mailer = this.require(origin, 'registration');
        const address = this.address(email);
        const message = await this.db.write(async tx => {
            const owner = await this.ownerOf(tx, address);
            const mailLocale =
                locale ?? (owner ? await this.auth.store.preferredLocale(tx, owner.userId) : undefined) ?? 'en';
            if (owner) {
                if (!(await this.issue(tx, 'notice', address, null))) return undefined;
                return this.letter(
                    address,
                    `Someone tried to create a Clowdy account with this email address, but it already has one.\n\nTo sign in, open ${this.config.publicOrigin}/login. If you forgot your password, reset it from the sign-in page.\n\nIf this wasn't you, you can ignore this email.\n`,
                    {
                        subject: messages.emails_8729d0ae38a0({}, { locale: mailLocale }),
                        headline: messages.emails_2f85548f7438({}, { locale: mailLocale }),
                        lead: messages.emails_ee528f182c80({}, { locale: mailLocale }),
                        action: {
                            title: messages.emails_bfd402b2f6f3({}, { locale: mailLocale }),
                            url: `${this.config.publicOrigin}/login`,
                        },
                        note: messages.emails_3ce6a1288cbe({}, { locale: mailLocale }),
                    },
                    mailLocale
                );
            }
            const token = await this.issue(tx, 'register', address, null);
            if (!token) return undefined;
            const url = this.link('register', token);
            return this.letter(
                address,
                `Open this link to finish creating your Clowdy account:\n\n${url}\n\nThe link works once and expires in 24 hours. If you didn't ask for an account, you can ignore this email.\n`,
                {
                    subject: messages.emails_f957e8a8ae60({}, { locale: mailLocale }),
                    headline: messages.emails_0d1fe19967e2({}, { locale: mailLocale }),
                    lead: messages.emails_654812f74b89({}, { locale: mailLocale }),
                    action: { title: messages.emails_798ca2ce18bf({}, { locale: mailLocale }), url },
                    note: messages.emails_40768608cb0f({}, { locale: mailLocale }),
                },
                mailLocale
            );
        });
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    async inspectRegistration(
        tx: BackendTransaction,
        origin: string,
        token: unknown
    ): Promise<{ email: string; expiresAt: number }> {
        this.require(origin, 'registration');
        const link = await this.find(tx, 'register', token);
        if (!link || (await this.ownerOf(tx, link.email))) return gone();
        return { email: link.email, expiresAt: link.expiresAt };
    }
    /** The person who opened the emailed link chooses the password, so a registration made by someone else gains nothing. */
    async completeRegistration(
        origin: string,
        token: unknown,
        name: unknown,
        password: unknown,
        locale?: MailLocale
    ): Promise<{ ok: true; userId: string }> {
        this.require(origin, 'registration');
        const display = nameOf(name as string);
        if (!validPassword(password)) return invalid();
        if (!(await this.db.read(tx => this.find(tx, 'register', token)))) return gone();
        await this.auth.reserveAttempts([['public-register', 30]]);
        const hash = await hashPassword(password);
        return await this.db.write(async tx => {
            const link = await this.find(tx, 'register', token);
            if (!link || (await this.ownerOf(tx, link.email))) return gone();
            if (await one(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [link.email])) return gone();
            const userId = crypto.randomUUID();
            await tx.execute('INSERT INTO users (id,name,preferred_locale) VALUES ($1,$2,$3)', [
                userId,
                display,
                locale ?? null,
            ]);
            await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [userId, link.email, hash]);
            await tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [userId, link.email, Date.now()]);
            await tx.execute("DELETE FROM email_links WHERE email=$1 AND purpose='register'", [link.email]);
            await this.auth.store.ensurePersonalOrganization(tx, userId);
            await this.auth.store.audit(tx, this.actor(userId), 'user.created', null, userId);
            await this.auth.store.audit(tx, this.actor(userId), 'account.email-verified', null, userId);
            return { ok: true as const, userId };
        });
    }
    async recover(origin: string, email: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        const mailer = this.require(origin, 'mail');
        const address = this.address(email);
        const message = await this.db.write(async tx => {
            const owner = await this.ownerOf(tx, address);
            if (!owner || !(await this.auth.store.isActiveUser(tx, owner.userId))) return undefined;
            const mailLocale = locale ?? (await this.auth.store.preferredLocale(tx, owner.userId)) ?? 'en';
            const token = await this.issue(tx, 'reset', address, owner.userId);
            if (!token) return undefined;
            const url = this.link('reset', token);
            return this.letter(
                address,
                `Open this link to choose a new password for your Clowdy account:\n\n${url}\n\nThe link works once and expires in 30 minutes. A new password signs you out everywhere, Clowdy Desktop included.\n\nIf you didn't ask for this, you can ignore this email; your password stays the same.\n`,
                {
                    subject: messages.emails_6786c137e052({}, { locale: mailLocale }),
                    headline: messages.emails_59fa4379be1f({}, { locale: mailLocale }),
                    lead: messages.emails_f1d8d70f39e2({}, { locale: mailLocale }),
                    action: { title: messages.emails_e0edfeb3a71a({}, { locale: mailLocale }), url },
                    note: messages.emails_ed0cf0ae7a42({}, { locale: mailLocale }),
                },
                mailLocale
            );
        });
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    /** Like a recovery link from the administrator: the new password ends every browser session and Desktop sign-in. */
    async reset(origin: string, token: unknown, password: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        this.require(origin, 'mail');
        if (!validPassword(password)) return invalid();
        if (!(await this.db.read(tx => this.find(tx, 'reset', token)))) return gone();
        const hash = await hashPassword(password);
        await this.db.write(async tx => {
            const link = await this.find(tx, 'reset', token);
            const owner = link && (await this.ownerOf(tx, link.email));
            if (
                !link?.userId ||
                owner?.userId !== link.userId ||
                !(await this.auth.store.isActiveUser(tx, link.userId))
            )
                return gone();
            const updated = await tx.execute('UPDATE account_passwords SET password=$1 WHERE "userId"=$2', [
                hash,
                link.userId,
            ]);
            if (!updated) {
                if (await one(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [link.email])) return gone();
                await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [link.userId, link.email, hash]);
            }
            await tx.execute('DELETE FROM email_links WHERE "userId"=$1 AND purpose=\'reset\'', [link.userId]);
            await tx.execute('DELETE FROM account_links WHERE "userId"=$1', [link.userId]);
            if (locale) await tx.execute('UPDATE users SET preferred_locale=$1 WHERE id=$2', [locale, link.userId]);
            await this.auth.revokeAll(tx, link.userId);
            await this.auth.store.audit(tx, this.actor(link.userId), 'account.password-reset', null, link.userId);
        });
        return { ok: true };
    }
    async personalOrganization(tx: BackendTransaction, userId: string): Promise<string | undefined> {
        if (backendAuthMode(this.config) !== 'public' || !(await this.auth.store.isActiveUser(tx, userId)))
            return undefined;
        if (!(await one(tx, 'SELECT 1 FROM account_emails WHERE "userId"=$1', [userId]))) return undefined;
        return await this.auth.store.ensurePersonalOrganization(tx, userId);
    }
    async account(tx: BackendTransaction, userId: string): Promise<BackendBrowserAccount> {
        return (await one(
            tx,
            'SELECT u.id AS id, u.name AS name, p.login AS login, e.email AS email FROM users u LEFT JOIN account_passwords p ON p."userId"=u.id LEFT JOIN account_emails e ON e."userId"=u.id WHERE u.id=$1',
            [userId]
        )) as BackendBrowserAccount;
    }
    /**
     * A signed-in account asks for a (new) address with its current password, so a borrowed session cannot move the
     * account to another mailbox. The address counts only once confirmed from that mailbox by the same account.
     */
    async requestEmail(
        origin: string,
        userId: string,
        email: unknown,
        password: unknown,
        locale: MailLocale = 'en',
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<{ ok: true }> {
        const mailer = this.require(origin, 'mail');
        const address = this.address(email);
        if (typeof password !== 'string' || password.length > 256) return invalid();
        const row = (await this.db.read(tx =>
            one(tx, 'SELECT password FROM account_passwords WHERE "userId"=$1', [userId])
        )) as {
            password: string;
        } | null;
        if (!row || !(await Bun.password.verify(password, row.password)))
            throw new BackendError('forbidden', 'The password is incorrect', { key: 'daemon_4fe4e97f0f01' });
        const message = await this.db.write(async tx => {
            await validateSession?.(tx);
            const current = await one<{ password: string }>(
                tx,
                'SELECT password FROM account_passwords WHERE "userId"=$1',
                [userId]
            );
            if (current?.password !== row.password || !(await this.auth.store.isActiveUser(tx, userId)))
                throw new BackendError('unauthorized');
            // An address that belongs to an account, this one or another, gets no mail; the answer is the same.
            if (await this.ownerOf(tx, address)) return undefined;
            const token = await this.issue(tx, 'email', address, userId);
            if (!token) return undefined;
            const url = this.link('email', token);
            return this.letter(
                address,
                `Open this link while signed in to your Clowdy account to use this address for it:\n\n${url}\n\nThe link works once and expires in 24 hours. If you didn't ask for this, you can ignore this email.\n`,
                {
                    subject: messages.emails_f957e8a8ae60({}, { locale }),
                    headline: messages.emails_c5660ab13a99({}, { locale }),
                    lead: messages.emails_9efe530d011c({}, { locale }),
                    action: { title: messages.emails_6e5cad2c2c11({}, { locale }), url },
                    note: messages.emails_5e288ac02f4a({}, { locale }),
                },
                locale
            );
        });
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    /**
     * Only the account that asked confirms, from a browser signed in to it: a link opened by anyone else attaches nothing.
     * The previous address hears about the change.
     */
    async confirmEmail(
        origin: string,
        userId: string,
        token: unknown,
        locale: MailLocale = 'en',
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<{ ok: true }> {
        const mailer = this.require(origin, 'mail');
        const notice = await this.db.write(async tx => {
            await validateSession?.(tx);
            const link = await this.find(tx, 'email', token);
            if (
                link?.userId !== userId ||
                !(await this.auth.store.isActiveUser(tx, userId)) ||
                (await this.ownerOf(tx, link.email))
            )
                return gone();
            const previous = (await one(tx, 'SELECT email FROM account_emails WHERE "userId"=$1', [userId])) as {
                email: string;
            } | null;
            await tx.execute(
                'INSERT INTO account_emails VALUES ($1,$2,$3) ON CONFLICT("userId") DO UPDATE SET email=excluded.email,"verifiedAt"=excluded."verifiedAt"',
                [userId, link.email, Date.now()]
            );
            // An account that signs in with an address moves to the new one; a username stays as it is. An address is
            // never another account's login, as address logins mirror verified addresses.
            await tx.execute('UPDATE account_passwords SET login=$1 WHERE "userId"=$2 AND login LIKE \'%@%\'', [
                link.email,
                userId,
            ]);
            await tx.execute("DELETE FROM email_links WHERE \"userId\"=$1 AND purpose IN ('email','reset')", [userId]);
            await this.auth.store.audit(tx, this.actor(userId), 'account.email-verified', null, userId);
            if (!previous) return undefined;
            const lead = messages.emails_changed_lead({ email: link.email }, { locale });
            const note = messages.emails_8a65ec4364dc({}, { locale });
            return this.letter(
                previous.email,
                `${lead}\n\n${note}\n`,
                {
                    subject: messages.emails_72e4381f5024({}, { locale }),
                    headline: messages.emails_5d92476278b0({}, { locale }),
                    lead,
                    note,
                },
                locale
            );
        });
        if (notice) this.send(mailer, notice);
        return { ok: true };
    }
    /** A new Organization with its creator as the only administrator; it reaches nobody else's Organizations or Spaces. */
    async createOrganization(
        origin: string,
        userId: string,
        name: unknown,
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<BackendBrowserOrganization> {
        this.require(origin, 'organizations');
        const display = nameOf(name as string);
        return await this.db.write(async tx => {
            await validateSession?.(tx);
            if (!(await this.auth.store.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
            if (!(await one(tx, 'SELECT 1 FROM account_emails WHERE "userId"=$1', [userId])))
                throw new BackendError('forbidden', 'Verify your email to create an organization', {
                    key: 'daemon_d4eea2f86f57',
                });
            const created = (await one(tx, 'SELECT count(*) AS n FROM organization_creators WHERE "userId"=$1', [
                userId,
            ])) as { n: number };
            if (created.n >= OWN_ORGANIZATION_LIMIT)
                throw new BackendError('conflict', "You've reached the limit of organizations you can create", {
                    key: 'daemon_0a1dcc128ffb',
                });
            const team = { id: crypto.randomUUID(), name: display };
            await tx.execute('INSERT INTO teams VALUES ($1,$2)', [team.id, team.name]);
            await allocateOrganizationRoute(tx, team.id);
            await tx.execute('INSERT INTO organization_creators VALUES ($1,$2,$3)', [team.id, userId, Date.now()]);
            await this.auth.store.audit(tx, this.actor(userId), 'organization.created', team.id, null, {
                name: team.name,
            });
            // The same write path an accepted invitation uses; only this account, only this new Organization.
            await this.auth.store.setMembership(
                tx,
                { kind: 'admin', backendId: this.auth.store.backendId },
                team.id,
                userId,
                { role: 'admin' }
            );
            return await this.auth.store.browserOrganization(tx, team);
        });
    }
}

async function one<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[] = []
): Promise<Row | null> {
    const row = await tx.one<Row>(query, bindings);
    return row === null
        ? null
        : (Object.fromEntries(
              Object.entries(row as Record<string, unknown>).map(([key, value]) => [
                  key,
                  typeof value === 'bigint' ? databaseNumber(value) : value,
              ])
          ) as Row);
}
