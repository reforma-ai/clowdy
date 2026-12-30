import { randomBytes, randomInt } from 'node:crypto';
import * as messages from '@clowdy/i18n/messages';

import { hashPassword, validPassword } from '../auth';
import { digest } from '../crypto';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { BackendInvitations } from '../invitations';
import { nameOf } from '../names';
import { conflictAccountState, DAY, invalidAccountInput, MINUTE, type PublicAccountRuntime } from './context';

import type { BackendTransaction } from '../database';
import type { MailLocale } from '../locale';

export const SIGNUP_CODE_LIFETIME_MS = DAY;

interface PendingSignupRow {
    email: string;
    name: string;
    password: string;
    code: string;
    preferred_locale: MailLocale | null;
    sends: number;
    sentAt: number;
}

async function pendingSignup(tx: BackendTransaction, binder: string): Promise<PendingSignupRow | null> {
    return await queryOne<PendingSignupRow>(
        tx,
        'SELECT * FROM pending_signups WHERE binder=$1 AND "expiresAt">$2 AND attempts<5',
        [digest(binder), Date.now()]
    );
}

async function assertSignupRecipient(
    runtime: PublicAccountRuntime,
    tx: BackendTransaction,
    invitationToken: string | undefined,
    address: string
) {
    if (!invitationToken) return;
    const invited = await new BackendInvitations(runtime.auth.store).signupEmail(tx, invitationToken);
    if (invited !== address) throw new BackendError('forbidden');
}

export async function startAccountSignup(
    runtime: PublicAccountRuntime,
    origin: string,
    email: unknown,
    name: unknown,
    password: unknown,
    locale: MailLocale = 'en',
    invitationToken?: string
): Promise<{ binder: string }> {
    const mailer = runtime.require(origin, invitationToken ? 'mail' : 'registration');
    const address = runtime.address(email);
    const display = nameOf(name as string);
    if (!validPassword(password)) return invalidAccountInput();
    if (invitationToken) await runtime.db.read(tx => assertSignupRecipient(runtime, tx, invitationToken, address));
    await runtime.auth.reserveAttempts([['public-register', 30]]);
    const hash = await hashPassword(password);
    const binder = randomBytes(32).toString('base64url');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = Date.now();
    const expiresAt = now + SIGNUP_CODE_LIFETIME_MS;
    const issued = await runtime.db.write(async tx => {
        await assertSignupRecipient(runtime, tx, invitationToken, address);
        await tx.execute('DELETE FROM pending_signups WHERE "expiresAt"<=$1', [now]);
        // Reuse durable address and global mail limits, without reserving an account or address.
        if (!(await runtime.issue(tx, 'notice', address, null))) return false;
        await tx.execute(
            'INSERT INTO pending_signups (binder,email,name,password,code,"expiresAt","sentAt",attempts,sends,preferred_locale) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [digest(binder), address, display, hash, digest(binder + code), expiresAt, now, 0, 1, locale]
        );
    });
    if (issued === false) throw new BackendError('rate_limited');
    if (!(await runtime.db.read(tx => runtime.ownerOf(tx, address))))
        runtime.send(
            mailer,
            runtime.letter(
                address,
                `Your verification code is ${code}\n\nIt expires in 24 hours. If you did not request it, ignore this email.`,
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

export async function resendAccountSignup(
    runtime: PublicAccountRuntime,
    origin: string,
    binder: string,
    locale?: MailLocale,
    invitationToken?: string
): Promise<{ ok: true }> {
    const mailer = runtime.require(origin, invitationToken ? 'mail' : 'registration');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const row = await runtime.db.write(async tx => {
        const pending = await pendingSignup(tx, binder);
        if (!pending) return conflictAccountState();
        await assertSignupRecipient(runtime, tx, invitationToken, pending.email);
        if (pending.sends >= 5 || pending.sentAt > Date.now() - MINUTE) throw new BackendError('rate_limited');
        if (!(await runtime.issue(tx, 'notice', pending.email, null))) return null;
        await tx.execute('UPDATE pending_signups SET code=$1,"sentAt"=$2,sends=sends+1 WHERE binder=$3', [
            digest(binder + code),
            Date.now(),
            digest(binder),
        ]);
        return pending;
    });
    if (!row) throw new BackendError('rate_limited');
    locale ??= row.preferred_locale ?? 'en';
    if (!(await runtime.db.read(tx => runtime.ownerOf(tx, row.email))))
        runtime.send(
            mailer,
            runtime.letter(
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

export async function verifyAccountSignup(
    runtime: PublicAccountRuntime,
    origin: string,
    binder: string,
    code: unknown,
    locale?: MailLocale,
    invitationToken?: string
) {
    runtime.require(origin, invitationToken ? 'mail' : 'registration');
    const result = await runtime.db.write(async tx => {
        const pending = await pendingSignup(tx, binder);
        if (!pending) return null;
        await assertSignupRecipient(runtime, tx, invitationToken, pending.email);
        await tx.execute('UPDATE pending_signups SET attempts=attempts+1 WHERE binder=$1', [digest(binder)]);
        if (typeof code !== 'string' || !/^\d{6}$/.test(code) || digest(binder + code) !== pending.code) return null;
        if (
            (await runtime.ownerOf(tx, pending.email)) ||
            (await queryOne(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [pending.email]))
        )
            return null;
        const userId = crypto.randomUUID();
        await tx.execute('INSERT INTO users (id,name,preferred_locale) VALUES ($1,$2,$3)', [
            userId,
            pending.name,
            locale ?? pending.preferred_locale ?? null,
        ]);
        await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [userId, pending.email, pending.password]);
        await tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [userId, pending.email, Date.now()]);
        await tx.execute('DELETE FROM pending_signups WHERE email=$1', [pending.email]);
        await tx.execute("DELETE FROM email_links WHERE email=$1 AND purpose='register'", [pending.email]);
        await runtime.auth.store.ensurePersonalOrganization(tx, userId);
        await runtime.auth.store.audit(tx, runtime.actor(userId), 'user.created', null, userId);
        await runtime.auth.store.audit(tx, runtime.actor(userId), 'account.email-verified', null, userId);
        return await runtime.auth.openSession(tx, userId, origin);
    });
    if (!result) return conflictAccountState();
    return result;
}

export async function registerAccountEmail(
    runtime: PublicAccountRuntime,
    origin: string,
    email: unknown,
    locale?: MailLocale
): Promise<{ ok: true }> {
    const mailer = runtime.require(origin, 'registration');
    const address = runtime.address(email);
    const message = await runtime.db.write(async tx => {
        const owner = await runtime.ownerOf(tx, address);
        const mailLocale =
            locale ?? (owner ? await runtime.auth.store.preferredLocale(tx, owner.userId) : undefined) ?? 'en';
        if (owner) {
            if (!(await runtime.issue(tx, 'notice', address, null))) return undefined;
            return runtime.letter(
                address,
                `Someone tried to create a Clowdy account with this email address, but it already has one.\n\nTo sign in, open ${runtime.config.publicOrigin}/login. If you forgot your password, reset it from the sign-in page.\n\nIf this wasn't you, you can ignore this email.\n`,
                {
                    subject: messages.emails_8729d0ae38a0({}, { locale: mailLocale }),
                    headline: messages.emails_2f85548f7438({}, { locale: mailLocale }),
                    lead: messages.emails_ee528f182c80({}, { locale: mailLocale }),
                    action: {
                        title: messages.emails_bfd402b2f6f3({}, { locale: mailLocale }),
                        url: `${runtime.config.publicOrigin}/login`,
                    },
                    note: messages.emails_3ce6a1288cbe({}, { locale: mailLocale }),
                },
                mailLocale
            );
        }
        const token = await runtime.issue(tx, 'register', address, null);
        if (!token) return undefined;
        const url = runtime.link('register', token);
        return runtime.letter(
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
    if (message) runtime.send(mailer, message);
    return { ok: true };
}

export async function inspectAccountRegistration(
    runtime: PublicAccountRuntime,
    tx: BackendTransaction,
    origin: string,
    token: unknown
): Promise<{ email: string; expiresAt: number }> {
    runtime.require(origin, 'registration');
    const link = await runtime.find(tx, 'register', token);
    if (!link || (await runtime.ownerOf(tx, link.email))) return conflictAccountState();
    return { email: link.email, expiresAt: link.expiresAt };
}

/** The person who opened the emailed link chooses the password, so a registration made by someone else gains nothing. */
export async function completeAccountRegistration(
    runtime: PublicAccountRuntime,
    origin: string,
    token: unknown,
    name: unknown,
    password: unknown,
    locale?: MailLocale
): Promise<{ ok: true; userId: string }> {
    runtime.require(origin, 'registration');
    const display = nameOf(name as string);
    if (!validPassword(password)) return invalidAccountInput();
    if (!(await runtime.db.read(tx => runtime.find(tx, 'register', token)))) return conflictAccountState();
    await runtime.auth.reserveAttempts([['public-register', 30]]);
    const hash = await hashPassword(password);
    return await runtime.db.write(async tx => {
        const link = await runtime.find(tx, 'register', token);
        if (!link || (await runtime.ownerOf(tx, link.email))) return conflictAccountState();
        if (await queryOne(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [link.email]))
            return conflictAccountState();
        const userId = crypto.randomUUID();
        await tx.execute('INSERT INTO users (id,name,preferred_locale) VALUES ($1,$2,$3)', [
            userId,
            display,
            locale ?? null,
        ]);
        await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [userId, link.email, hash]);
        await tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [userId, link.email, Date.now()]);
        await tx.execute("DELETE FROM email_links WHERE email=$1 AND purpose='register'", [link.email]);
        await runtime.auth.store.ensurePersonalOrganization(tx, userId);
        await runtime.auth.store.audit(tx, runtime.actor(userId), 'user.created', null, userId);
        await runtime.auth.store.audit(tx, runtime.actor(userId), 'account.email-verified', null, userId);
        return { ok: true as const, userId };
    });
}
