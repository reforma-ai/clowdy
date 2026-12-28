import * as messages from '@clowdy/i18n/messages';

import { hashPassword, validPassword } from '../auth';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { conflictAccountState, invalidAccountInput, type PublicAccountRuntime } from './context';

import type { BackendTransaction } from '../database';
import type { MailLocale } from '../locale';

export async function recoverAccountPassword(
    runtime: PublicAccountRuntime,
    origin: string,
    email: unknown,
    locale?: MailLocale
): Promise<{ ok: true }> {
    const mailer = runtime.require(origin, 'mail');
    const address = runtime.address(email);
    const message = await runtime.db.write(async tx => {
        const owner = await runtime.ownerOf(tx, address);
        if (!owner || !(await runtime.auth.store.isActiveUser(tx, owner.userId))) return undefined;
        const mailLocale = locale ?? (await runtime.auth.store.preferredLocale(tx, owner.userId)) ?? 'en';
        const token = await runtime.issue(tx, 'reset', address, owner.userId);
        if (!token) return undefined;
        const url = runtime.link('reset', token);
        return runtime.letter(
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
    if (message) runtime.send(mailer, message);
    return { ok: true };
}

/** Like a recovery link from the administrator: the new password ends every browser session and Desktop sign-in. */
export async function resetAccountPassword(
    runtime: PublicAccountRuntime,
    origin: string,
    token: unknown,
    password: unknown,
    locale?: MailLocale
): Promise<{ ok: true }> {
    runtime.require(origin, 'mail');
    if (!validPassword(password)) return invalidAccountInput();
    if (!(await runtime.db.read(tx => runtime.find(tx, 'reset', token)))) return conflictAccountState();
    const hash = await hashPassword(password);
    await runtime.db.write(async tx => {
        const link = await runtime.find(tx, 'reset', token);
        const owner = link && (await runtime.ownerOf(tx, link.email));
        if (!link?.userId || owner?.userId !== link.userId || !(await runtime.auth.store.isActiveUser(tx, link.userId)))
            return conflictAccountState();
        const updated = await tx.execute('UPDATE account_passwords SET password=$1 WHERE "userId"=$2', [
            hash,
            link.userId,
        ]);
        if (!updated) {
            if (await queryOne(tx, 'SELECT 1 FROM account_passwords WHERE login=$1', [link.email]))
                return conflictAccountState();
            await tx.execute('INSERT INTO account_passwords VALUES ($1,$2,$3)', [link.userId, link.email, hash]);
        }
        await tx.execute('DELETE FROM email_links WHERE "userId"=$1 AND purpose=\'reset\'', [link.userId]);
        await tx.execute('DELETE FROM account_links WHERE "userId"=$1', [link.userId]);
        if (locale) await tx.execute('UPDATE users SET preferred_locale=$1 WHERE id=$2', [locale, link.userId]);
        await runtime.auth.revokeAll(tx, link.userId);
        await runtime.auth.store.audit(tx, runtime.actor(link.userId), 'account.password-reset', null, link.userId);
    });
    return { ok: true };
}

/**
 * A signed-in account asks for a (new) address with its current password, so a borrowed session cannot move the
 * account to another mailbox. The address counts only once confirmed from that mailbox by the same account.
 */
export async function requestAccountEmailChange(
    runtime: PublicAccountRuntime,
    origin: string,
    userId: string,
    email: unknown,
    password: unknown,
    locale: MailLocale = 'en',
    validateSession?: (tx: BackendTransaction) => Promise<unknown>
): Promise<{ ok: true }> {
    const mailer = runtime.require(origin, 'mail');
    const address = runtime.address(email);
    if (typeof password !== 'string' || password.length > 256) return invalidAccountInput();
    const row = await runtime.db.read(tx =>
        queryOne<{ password: string }>(tx, 'SELECT password FROM account_passwords WHERE "userId"=$1', [userId])
    );
    // The same limit as sign-in: a borrowed session must not become a way to guess the password.
    await runtime.auth.reserveAttempts([[`email-change:${userId}`, 8]]);
    if (!row || !(await Bun.password.verify(password, row.password)))
        throw new BackendError('forbidden', 'The password is incorrect', { key: 'daemon_4fe4e97f0f01' });
    const message = await runtime.db.write(async tx => {
        await validateSession?.(tx);
        const current = await queryOne<{ password: string }>(
            tx,
            'SELECT password FROM account_passwords WHERE "userId"=$1',
            [userId]
        );
        if (current?.password !== row.password || !(await runtime.auth.store.isActiveUser(tx, userId)))
            throw new BackendError('unauthorized');
        // An address that belongs to an account, this one or another, gets no mail; the answer is the same.
        if (await runtime.ownerOf(tx, address)) return undefined;
        const token = await runtime.issue(tx, 'email', address, userId);
        if (!token) return undefined;
        const url = runtime.link('email', token);
        return runtime.letter(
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
    if (message) runtime.send(mailer, message);
    return { ok: true };
}

/**
 * Only the account that asked confirms, from a browser signed in to it: a link opened by anyone else attaches nothing.
 * The previous address hears about the change.
 */
export async function confirmAccountEmailChange(
    runtime: PublicAccountRuntime,
    origin: string,
    userId: string,
    token: unknown,
    locale: MailLocale = 'en',
    validateSession?: (tx: BackendTransaction) => Promise<unknown>
): Promise<{ ok: true }> {
    const mailer = runtime.require(origin, 'mail');
    const notice = await runtime.db.write(async tx => {
        await validateSession?.(tx);
        const link = await runtime.find(tx, 'email', token);
        if (
            link?.userId !== userId ||
            !(await runtime.auth.store.isActiveUser(tx, userId)) ||
            (await runtime.ownerOf(tx, link.email))
        )
            return conflictAccountState();
        const previous = await queryOne<{ email: string }>(tx, 'SELECT email FROM account_emails WHERE "userId"=$1', [
            userId,
        ]);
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
        await runtime.auth.store.audit(tx, runtime.actor(userId), 'account.email-verified', null, userId);
        if (!previous) return undefined;
        const lead = messages.emails_changed_lead({ email: link.email }, { locale });
        const note = messages.emails_8a65ec4364dc({}, { locale });
        return runtime.letter(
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
    if (notice) runtime.send(mailer, notice);
    return { ok: true };
}
