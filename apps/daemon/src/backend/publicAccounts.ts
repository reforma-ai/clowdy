import * as m from '@clowdy/i18n/messages';

import { digest } from './crypto';
import { queryOne } from './database';
import { MAILS_PER_MINUTE, OWN_ORGANIZATION_LIMIT, PublicAccountRuntime } from './publicAccounts/context';
import { type BackendLoginNoticeInput, sendLoginNotification } from './publicAccounts/loginNotice';
import {
    confirmAccountEmailChange,
    recoverAccountPassword,
    requestAccountEmailChange,
    resetAccountPassword,
} from './publicAccounts/recoveryAndEmail';
import {
    completeAccountRegistration,
    inspectAccountRegistration,
    registerAccountEmail,
    resendAccountSignup,
    startAccountSignup,
    verifyAccountSignup,
} from './publicAccounts/signup';
import { backendAuthMode } from './publicAuthConfig';

import type {
    BackendAuthCapabilities,
    BackendBrowserAccount,
    BackendBrowserOrganization,
    BackendInvitationIssueResult,
} from '@clowdy/protocol';
import type { BackendAuth } from './auth';
import type { BackendTransaction } from './database';
import type { MailLocale } from './locale';
import type { BackendMailer } from './mail';
import type { BackendPublicAuthConfig } from './publicAuthConfig';

export { OWN_ORGANIZATION_LIMIT };

/**
 * Public accounts of a hosted backend: registration with a verified email, password recovery by email, an address for an
 * existing account, and Organizations an account creates for itself. Every flow is off unless configured, and email flows
 * answer only at the configured public origin. Requests that name an address answer the same whether or not it has an
 * account; only the mailbox learns more.
 */
export class BackendPublicAccounts {
    private readonly runtime: PublicAccountRuntime;

    constructor(
        readonly auth: BackendAuth,
        readonly config: BackendPublicAuthConfig,
        mailer?: BackendMailer
    ) {
        this.runtime = new PublicAccountRuntime(auth, config, mailer);
    }

    capabilities(origin: string): BackendAuthCapabilities {
        return this.runtime.capabilities(origin);
    }

    /** Settles once every mail started so far was handed over or failed; for tests and orderly shutdown. */
    idle(): Promise<void> {
        return this.runtime.idle();
    }

    async prepareInvitationDelivery(
        tx: BackendTransaction,
        origin: string,
        invitation: BackendInvitationIssueResult,
        locale: MailLocale = 'en'
    ): Promise<() => Promise<BackendInvitationIssueResult>> {
        const to = invitation.inviteeEmail;
        if (!to || !this.capabilities(origin).emailVerification) return async () => invitation;
        const mailer = this.runtime.require(origin, 'mail');
        if (
            !(await this.auth.reserveIn(tx, [
                [`invitation-mail:${digest(to)}`, 2],
                ['mail-global', MAILS_PER_MINUTE],
            ]))
        )
            return async () => ({ ...invitation, delivery: 'failed' });
        const team = await queryOne<{ name: string }>(tx, 'SELECT name FROM teams WHERE id=$1', [invitation.teamId]);
        const organization = team!.name;
        const url = `${this.config.publicOrigin}/#invite=${encodeURIComponent(invitation.token)}`;
        const subject = m.emails_invited_subject({ organization }, { locale });
        const headline = m.emails_invited_headline({}, { locale });
        const lead = m.emails_invited_lead({ organization }, { locale });
        const action = m.emails_invited_action({}, { locale });
        const note = m.emails_invited_note({}, { locale });
        const englishText = [
            m.emails_invited_lead({ organization }, { locale: 'en' }),
            `${m.emails_invited_action({}, { locale: 'en' })}: ${url}`,
            m.emails_invited_note({}, { locale: 'en' }),
        ].join('\n\n');
        const message = this.runtime.letter(
            to,
            englishText,
            { subject, headline, lead, action: { title: action, url }, note },
            locale
        );
        return async () => {
            // Keep the result and copyable link available before clients time out on a slow mail server.
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<'pending'>(resolve => {
                timer = setTimeout(() => resolve('pending'), 5000);
            });
            try {
                const sent = await Promise.race([this.runtime.send(mailer, message), deadline]);
                return { ...invitation, delivery: sent === 'pending' ? sent : sent ? 'sent' : 'failed' };
            } finally {
                clearTimeout(timer);
            }
        };
    }

    startSignup(
        origin: string,
        email: unknown,
        name: unknown,
        password: unknown,
        locale: MailLocale = 'en',
        invitationToken?: string
    ) {
        return startAccountSignup(this.runtime, origin, email, name, password, locale, invitationToken);
    }

    resendSignup(origin: string, binder: string, locale?: MailLocale, invitationToken?: string) {
        return resendAccountSignup(this.runtime, origin, binder, locale, invitationToken);
    }

    verifySignup(origin: string, binder: string, code: unknown, locale?: MailLocale, invitationToken?: string) {
        return verifyAccountSignup(this.runtime, origin, binder, code, locale, invitationToken);
    }

    register(origin: string, email: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        return registerAccountEmail(this.runtime, origin, email, locale);
    }

    inspectRegistration(
        tx: BackendTransaction,
        origin: string,
        token: unknown
    ): Promise<{ email: string; expiresAt: number }> {
        return inspectAccountRegistration(this.runtime, tx, origin, token);
    }

    completeRegistration(
        origin: string,
        token: unknown,
        name: unknown,
        password: unknown,
        locale?: MailLocale
    ): Promise<{ ok: true; userId: string }> {
        return completeAccountRegistration(this.runtime, origin, token, name, password, locale);
    }

    recover(origin: string, email: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        return recoverAccountPassword(this.runtime, origin, email, locale);
    }

    reset(origin: string, token: unknown, password: unknown, locale?: MailLocale): Promise<{ ok: true }> {
        return resetAccountPassword(this.runtime, origin, token, password, locale);
    }

    notifyLogin(origin: string, userId: string, input: BackendLoginNoticeInput, locale?: MailLocale): Promise<void> {
        return sendLoginNotification(this.runtime, origin, userId, input, locale);
    }

    async personalOrganization(tx: BackendTransaction, userId: string): Promise<string | undefined> {
        if (backendAuthMode(this.config) !== 'public' || !(await this.auth.store.isActiveUser(tx, userId)))
            return undefined;
        if (!(await queryOne(tx, 'SELECT 1 FROM account_emails WHERE "userId"=$1', [userId]))) return undefined;
        return await this.auth.store.ensurePersonalOrganization(tx, userId);
    }

    async account(tx: BackendTransaction, userId: string): Promise<BackendBrowserAccount> {
        return (await queryOne<BackendBrowserAccount>(
            tx,
            'SELECT u.id AS id, u.name AS name, p.login AS login, e.email AS email FROM users u LEFT JOIN account_passwords p ON p."userId"=u.id LEFT JOIN account_emails e ON e."userId"=u.id WHERE u.id=$1',
            [userId]
        ))!;
    }

    requestEmail(
        origin: string,
        userId: string,
        email: unknown,
        password: unknown,
        locale: MailLocale = 'en',
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<{ ok: true }> {
        return requestAccountEmailChange(this.runtime, origin, userId, email, password, locale, validateSession);
    }

    confirmEmail(
        origin: string,
        userId: string,
        token: unknown,
        locale: MailLocale = 'en',
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<{ ok: true }> {
        return confirmAccountEmailChange(this.runtime, origin, userId, token, locale, validateSession);
    }

    /** A new Organization with its creator as the only administrator; it reaches nobody else's Organizations or Spaces. */
    async createOrganization(
        origin: string,
        userId: string,
        name: unknown,
        validateSession?: (tx: BackendTransaction) => Promise<unknown>
    ): Promise<BackendBrowserOrganization> {
        this.runtime.require(origin, 'organizations');
        return await this.runtime.db.write(async tx => {
            await validateSession?.(tx);
            return await this.auth.store.createClientOrganization(tx, userId, name, {
                requireVerifiedEmail: true,
                maxOwned: OWN_ORGANIZATION_LIMIT,
            });
        });
    }
}
