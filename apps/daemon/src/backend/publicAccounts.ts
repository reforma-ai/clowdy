import { randomBytes, randomInt } from 'node:crypto';
import * as messages from '@clowdy/i18n/messages';

import { hashPassword, normalizeEmail, validPassword } from './auth';
import { type MailLocale } from './locale';
import { renderLetterHtml } from './mailLetter';
import { backendAuthMode, SOCIAL_PROVIDERS } from './publicAuthConfig';
import { allocateOrganizationRoute, BackendError, digest, nameOf } from './store';

import type { BackendAuthCapabilities, BackendBrowserAccount, BackendBrowserOrganization } from '@clowdy/protocol';
import type { BackendAuth } from './auth';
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
    private issue(purpose: Purpose, email: string, userId: string | null): string | undefined {
        const now = Date.now();
        this.db.run('DELETE FROM email_links WHERE expiresAt<=?', [now]);
        const kinds = purpose === 'register' || purpose === 'notice' ? ['register', 'notice'] : [purpose];
        const recent = this.db
            .query(
                `SELECT count(*) AS n, max(createdAt) AS last FROM email_links WHERE email=? AND purpose IN (${kinds.map(() => '?').join(',')})${purpose === 'email' ? ' AND userId=?' : ''}`
            )
            .get(email, ...kinds, ...(purpose === 'email' ? [userId] : [])) as { n: number; last: number | null };
        if (recent.n >= LINKS_PER_ADDRESS || (recent.last !== null && recent.last > now - MINUTE)) return undefined;
        try {
            this.auth.reserveAttempts([['mail-global', MAILS_PER_MINUTE]]);
        } catch {
            console.warn('Backend mail limit reached: a mail was not sent');
            return undefined;
        }
        const token = randomBytes(32).toString('base64url');
        this.db.run('INSERT INTO email_links VALUES (?,?,?,?,?,?)', [
            digest(token),
            purpose,
            email,
            userId,
            now,
            now + LIFETIME[purpose],
        ]);
        return token;
    }
    private find(purpose: Purpose, token: unknown): Link | null {
        if (typeof token !== 'string' || token.length > 128) return invalid();
        return this.db
            .query('SELECT email,userId,expiresAt FROM email_links WHERE hash=? AND purpose=? AND expiresAt>?')
            .get(digest(token), purpose, Date.now()) as Link | null;
    }
    private address(email: unknown): string {
        return normalizeEmail(email) ?? invalid();
    }
    private ownerOf(email: string) {
        return this.db.query('SELECT userId FROM account_emails WHERE email=?').get(email) as { userId: string } | null;
    }
    private actor(userId: string) {
        return { kind: 'client' as const, backendId: this.auth.store.backendId, userId };
    }

    async startSignup(origin: string, email: unknown, name: unknown, password: unknown, locale: MailLocale = 'en') {
        const mailer = this.require(origin, 'registration');
        const address = this.address(email);
        const display = nameOf(name as string);
        if (!validPassword(password)) return invalid();
        this.auth.reserveAttempts([['public-register', 30]]);
        const hash = await hashPassword(password);
        const binder = randomBytes(32).toString('base64url');
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const now = Date.now();
        this.db
            .transaction(() => {
                this.db.run('DELETE FROM pending_signups WHERE expiresAt<=?', [now]);
                // Reuse durable address and global mail limits, without reserving an account or address.
                if (!this.issue('notice', address, null)) throw new BackendError('rate_limited');
                this.db.run(
                    'INSERT INTO pending_signups (binder,email,name,password,code,expiresAt,sentAt,attempts,sends,preferred_locale) VALUES (?,?,?,?,?,?,?,?,?,?)',
                    [
                        digest(binder),
                        address,
                        display,
                        hash,
                        digest(binder + code),
                        now + 15 * MINUTE,
                        now,
                        0,
                        1,
                        locale,
                    ]
                );
            })
            .immediate();
        if (!this.ownerOf(address))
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
    resendSignup(origin: string, binder: string, locale?: MailLocale) {
        const mailer = this.require(origin, 'registration');
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const row = this.db
            .transaction(() => {
                const pending = this.pendingSignup(binder);
                if (!pending) return gone();
                if (pending.sends >= 5 || pending.sentAt > Date.now() - MINUTE) throw new BackendError('rate_limited');
                if (!this.issue('notice', pending.email, null)) throw new BackendError('rate_limited');
                this.db.run('UPDATE pending_signups SET code=?,sentAt=?,sends=sends+1 WHERE binder=?', [
                    digest(binder + code),
                    Date.now(),
                    digest(binder),
                ]);
                return pending;
            })
            .immediate();
        locale ??= row.preferred_locale ?? 'en';
        if (!this.ownerOf(row.email))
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
    private pendingSignup(binder: string) {
        return this.db
            .query('SELECT * FROM pending_signups WHERE binder=? AND expiresAt>? AND attempts<5')
            .get(digest(binder), Date.now()) as {
            email: string;
            name: string;
            password: string;
            code: string;
            preferred_locale: MailLocale | null;
            sends: number;
            sentAt: number;
        } | null;
    }
    verifySignup(origin: string, binder: string, code: unknown, locale?: MailLocale) {
        this.require(origin, 'registration');
        const result = this.db
            .transaction(() => {
                const pending = this.pendingSignup(binder);
                if (!pending) return null;
                this.db.run('UPDATE pending_signups SET attempts=attempts+1 WHERE binder=?', [digest(binder)]);
                if (typeof code !== 'string' || !/^\d{6}$/.test(code) || digest(binder + code) !== pending.code)
                    return null;
                if (
                    this.ownerOf(pending.email) ||
                    this.db.query('SELECT 1 FROM account_passwords WHERE login=?').get(pending.email)
                )
                    return null;
                const userId = crypto.randomUUID();
                this.db.run('INSERT INTO users (id,name,preferred_locale) VALUES (?,?,?)', [
                    userId,
                    pending.name,
                    locale ?? pending.preferred_locale ?? null,
                ]);
                this.db.run('INSERT INTO account_passwords VALUES (?,?,?)', [userId, pending.email, pending.password]);
                this.db.run('INSERT INTO account_emails VALUES (?,?,?)', [userId, pending.email, Date.now()]);
                this.db.run('DELETE FROM pending_signups WHERE email=?', [pending.email]);
                this.db.run("DELETE FROM email_links WHERE email=? AND purpose='register'", [pending.email]);
                this.auth.store.ensurePersonalOrganization(userId);
                this.auth.store.audit(this.actor(userId), 'user.created', null, userId);
                this.auth.store.audit(this.actor(userId), 'account.email-verified', null, userId);
                return this.auth.openSession(userId, origin);
            })
            .immediate();
        if (!result) return gone();
        return result;
    }

    register(origin: string, email: unknown, locale?: MailLocale): { ok: true } {
        const mailer = this.require(origin, 'registration');
        const address = this.address(email);
        const message = this.db
            .transaction((): BackendMailMessage | undefined => {
                const owner = this.ownerOf(address);
                const mailLocale =
                    locale ?? (owner ? this.auth.store.preferredLocale(owner.userId) : undefined) ?? 'en';
                if (owner) {
                    if (!this.issue('notice', address, null)) return undefined;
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
                const token = this.issue('register', address, null);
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
            })
            .immediate();
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    inspectRegistration(origin: string, token: unknown): { email: string; expiresAt: number } {
        this.require(origin, 'registration');
        const link = this.find('register', token);
        if (!link || this.ownerOf(link.email)) return gone();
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
        if (!this.find('register', token)) return gone();
        this.auth.reserveAttempts([['public-register', 30]]);
        const hash = await hashPassword(password);
        return this.db
            .transaction(() => {
                const link = this.find('register', token);
                if (!link || this.ownerOf(link.email)) return gone();
                if (this.db.query('SELECT 1 FROM account_passwords WHERE login=?').get(link.email)) return gone();
                const userId = crypto.randomUUID();
                this.db.run('INSERT INTO users (id,name,preferred_locale) VALUES (?,?,?)', [
                    userId,
                    display,
                    locale ?? null,
                ]);
                this.db.run('INSERT INTO account_passwords VALUES (?,?,?)', [userId, link.email, hash]);
                this.db.run('INSERT INTO account_emails VALUES (?,?,?)', [userId, link.email, Date.now()]);
                this.db.run("DELETE FROM email_links WHERE email=? AND purpose='register'", [link.email]);
                this.auth.store.ensurePersonalOrganization(userId);
                this.auth.store.audit(this.actor(userId), 'user.created', null, userId);
                this.auth.store.audit(this.actor(userId), 'account.email-verified', null, userId);
                return { ok: true as const, userId };
            })
            .immediate();
    }
    recover(origin: string, email: unknown, locale?: MailLocale): { ok: true } {
        const mailer = this.require(origin, 'mail');
        const address = this.address(email);
        const message = this.db
            .transaction((): BackendMailMessage | undefined => {
                const owner = this.ownerOf(address);
                if (!owner || !this.auth.store.isActiveUser(owner.userId)) return undefined;
                const mailLocale = locale ?? this.auth.store.preferredLocale(owner.userId) ?? 'en';
                const token = this.issue('reset', address, owner.userId);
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
            })
            .immediate();
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    /** Like a recovery link from the administrator: the new password ends every browser session and Desktop sign-in. */
    async reset(origin: string, token: unknown, password: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        this.require(origin, 'mail');
        if (!validPassword(password)) return invalid();
        if (!this.find('reset', token)) return gone();
        const hash = await hashPassword(password);
        this.db
            .transaction(() => {
                const link = this.find('reset', token);
                const owner = link && this.ownerOf(link.email);
                if (!link?.userId || owner?.userId !== link.userId || !this.auth.store.isActiveUser(link.userId))
                    return gone();
                const updated = this.db.run('UPDATE account_passwords SET password=? WHERE userId=?', [
                    hash,
                    link.userId,
                ]);
                if (!updated.changes) {
                    if (this.db.query('SELECT 1 FROM account_passwords WHERE login=?').get(link.email)) return gone();
                    this.db.run('INSERT INTO account_passwords VALUES (?,?,?)', [link.userId, link.email, hash]);
                }
                this.db.run("DELETE FROM email_links WHERE userId=? AND purpose='reset'", [link.userId]);
                this.db.run('DELETE FROM account_links WHERE userId=?', [link.userId]);
                if (locale) this.db.run('UPDATE users SET preferred_locale=? WHERE id=?', [locale, link.userId]);
                this.auth.revokeAll(link.userId);
                this.auth.store.audit(this.actor(link.userId), 'account.password-reset', null, link.userId);
            })
            .immediate();
        return { ok: true };
    }
    personalOrganization(userId: string): string | undefined {
        if (backendAuthMode(this.config) !== 'public' || !this.auth.store.isActiveUser(userId)) return undefined;
        if (!this.db.query('SELECT 1 FROM account_emails WHERE userId=?').get(userId)) return undefined;
        return this.auth.store.ensurePersonalOrganization(userId);
    }
    account(userId: string): BackendBrowserAccount {
        return this.db
            .query(
                'SELECT u.id AS id, u.name AS name, p.login AS login, e.email AS email FROM users u LEFT JOIN account_passwords p ON p.userId=u.id LEFT JOIN account_emails e ON e.userId=u.id WHERE u.id=?'
            )
            .get(userId) as BackendBrowserAccount;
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
        locale: MailLocale = 'en'
    ): Promise<{ ok: true }> {
        const mailer = this.require(origin, 'mail');
        const address = this.address(email);
        if (typeof password !== 'string' || password.length > 256) return invalid();
        const row = this.db.query('SELECT password FROM account_passwords WHERE userId=?').get(userId) as {
            password: string;
        } | null;
        if (!row || !(await Bun.password.verify(password, row.password)))
            throw new BackendError('forbidden', 'The password is incorrect', { key: 'daemon_4fe4e97f0f01' });
        const message = this.db
            .transaction((): BackendMailMessage | undefined => {
                if (!this.auth.store.isActiveUser(userId)) throw new BackendError('unauthorized');
                // An address that belongs to an account, this one or another, gets no mail; the answer is the same.
                if (this.ownerOf(address)) return undefined;
                const token = this.issue('email', address, userId);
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
            })
            .immediate();
        if (message) this.send(mailer, message);
        return { ok: true };
    }
    /**
     * Only the account that asked confirms, from a browser signed in to it: a link opened by anyone else attaches nothing.
     * The previous address hears about the change.
     */
    confirmEmail(origin: string, userId: string, token: unknown, locale: MailLocale = 'en'): { ok: true } {
        const mailer = this.require(origin, 'mail');
        const notice = this.db
            .transaction((): BackendMailMessage | undefined => {
                const link = this.find('email', token);
                if (link?.userId !== userId || !this.auth.store.isActiveUser(userId) || this.ownerOf(link.email))
                    return gone();
                const previous = this.db.query('SELECT email FROM account_emails WHERE userId=?').get(userId) as {
                    email: string;
                } | null;
                this.db.run(
                    'INSERT INTO account_emails VALUES (?,?,?) ON CONFLICT(userId) DO UPDATE SET email=excluded.email,verifiedAt=excluded.verifiedAt',
                    [userId, link.email, Date.now()]
                );
                // An account that signs in with an address moves to the new one; a username stays as it is. An address is
                // never another account's login, as address logins mirror verified addresses.
                this.db.run("UPDATE account_passwords SET login=? WHERE userId=? AND login LIKE '%@%'", [
                    link.email,
                    userId,
                ]);
                this.db.run("DELETE FROM email_links WHERE userId=? AND purpose IN ('email','reset')", [userId]);
                this.auth.store.audit(this.actor(userId), 'account.email-verified', null, userId);
                if (!previous) return undefined;
                return this.letter(
                    previous.email,
                    `The email for your Clowdy account was changed to ${link.email}. This address no longer signs in or recovers the account.\n\nIf you didn't make this change, contact the administrator of your Clowdy server.\n`,
                    {
                        subject: messages.emails_72e4381f5024({}, { locale }),
                        headline: messages.emails_5d92476278b0({}, { locale }),
                        lead: messages.emails_changed_lead({ email: link.email }, { locale }),
                        note: messages.emails_8a65ec4364dc({}, { locale }),
                    },
                    locale
                );
            })
            .immediate();
        if (notice) this.send(mailer, notice);
        return { ok: true };
    }
    /** A new Organization with its creator as the only administrator; it reaches nobody else's Organizations or Spaces. */
    createOrganization(origin: string, userId: string, name: unknown): BackendBrowserOrganization {
        this.require(origin, 'organizations');
        const display = nameOf(name as string);
        return this.db
            .transaction(() => {
                if (!this.auth.store.isActiveUser(userId)) throw new BackendError('unauthorized');
                if (!this.db.query('SELECT 1 FROM account_emails WHERE userId=?').get(userId))
                    throw new BackendError('forbidden', 'Verify your email to create an organization', {
                        key: 'daemon_d4eea2f86f57',
                    });
                const created = this.db
                    .query('SELECT count(*) AS n FROM organization_creators WHERE userId=?')
                    .get(userId) as { n: number };
                if (created.n >= OWN_ORGANIZATION_LIMIT)
                    throw new BackendError('conflict', "You've reached the limit of organizations you can create", {
                        key: 'daemon_0a1dcc128ffb',
                    });
                const team = { id: crypto.randomUUID(), name: display };
                this.db.run('INSERT INTO teams VALUES (?,?)', [team.id, team.name]);
                allocateOrganizationRoute(this.db, team.id);
                this.db.run('INSERT INTO organization_creators VALUES (?,?,?)', [team.id, userId, Date.now()]);
                this.auth.store.audit(this.actor(userId), 'organization.created', team.id, null, { name: team.name });
                // The same write path an accepted invitation uses; only this account, only this new Organization.
                this.auth.store.setMembership(
                    { kind: 'admin', backendId: this.auth.store.backendId },
                    team.id,
                    userId,
                    { role: 'admin' }
                );
                return this.auth.store.browserOrganization(team);
            })
            .immediate();
    }
}
