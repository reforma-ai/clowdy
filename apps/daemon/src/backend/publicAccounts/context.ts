import { randomBytes } from 'node:crypto';

import { normalizeEmail } from '../auth';
import { digest } from '../crypto';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { renderLetterHtml } from '../mailLetter';
import { backendAuthMode, SOCIAL_PROVIDERS } from '../publicAuthConfig';

import type { BackendAuthCapabilities } from '@clowdy/protocol';
import type { BackendAuth } from '../auth';
import type { BackendTransaction } from '../database';
import type { MailLocale } from '../locale';
import type { BackendMailer, BackendMailMessage } from '../mail';
import type { BackendLetter } from '../mailLetter';
import type { BackendPublicAuthConfig } from '../publicAuthConfig';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
/** Link lifetimes: a registration or address confirmation lasts a day, a password reset half an hour. */
export const LIFETIME = { register: DAY, email: DAY, reset: 30 * MINUTE, notice: DAY } as const;
/** Mails to one address: at most this many live links of a kind, at least a minute apart. Extra requests send nothing. */
const LINKS_PER_ADDRESS = 5;
/** Mails the backend sends a minute; over it, requests answer the same and send nothing. */
const MAILS_PER_MINUTE = 300;
/** Organizations one account may create for itself. */
export const OWN_ORGANIZATION_LIMIT = 10;

export type LinkPurpose = keyof typeof LIFETIME;

export interface EmailLinkRecord {
    email: string;
    userId: string | null;
    expiresAt: number;
}

export const invalidAccountInput = (): never => {
    throw new BackendError('invalid');
};

export const conflictAccountState = (): never => {
    throw new BackendError('conflict');
};

/** Shared capabilities, mail delivery queue, and one-time email link primitives for `BackendPublicAccounts`. */
export class PublicAccountRuntime {
    private readonly deliveries = new Set<Promise<void>>();

    constructor(
        readonly auth: BackendAuth,
        readonly config: BackendPublicAuthConfig,
        private readonly mailer?: BackendMailer
    ) {}

    get db() {
        return this.auth.store.db;
    }

    private atPublicOrigin(origin: string): boolean {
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
    require(origin: string, feature: 'mail' | 'registration' | 'organizations'): BackendMailer {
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
    send(mailer: BackendMailer, message: BackendMailMessage): void {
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
    letter(to: string, englishText: string, letter: BackendLetter, locale: MailLocale): BackendMailMessage {
        const text =
            locale === 'en'
                ? englishText
                : [letter.headline, letter.lead, letter.code, letter.action?.url, letter.note]
                      .filter(Boolean)
                      .join('\n\n');
        return { to, subject: letter.subject, text, html: renderLetterHtml(letter, this.config.publicOrigin!, locale) };
    }

    link(purpose: LinkPurpose, token: string): string {
        const path = purpose === 'register' ? '/signup' : purpose === 'reset' ? '/reset-password' : '/login';
        return `${this.config.publicOrigin}${path}#${purpose}=${token}`;
    }

    /**
     * Inside a write transaction: a new one-time link, or `undefined` when the address had enough mail for now or the
     * backend sent its share for this minute. Address-change links count per account, so one account cannot use up an
     * address another account asks for.
     */
    async issue(
        tx: BackendTransaction,
        purpose: LinkPurpose,
        email: string,
        userId: string | null
    ): Promise<string | undefined> {
        const now = Date.now();
        await tx.execute('DELETE FROM email_links WHERE "expiresAt"<=$1', [now]);
        const kinds = purpose === 'register' || purpose === 'notice' ? ['register', 'notice'] : [purpose];
        const recent = (await queryOne<{ n: number; last: number | null }>(
            tx,
            `SELECT count(*) AS n, max("createdAt") AS last FROM email_links WHERE email=$1 AND purpose IN (${kinds.map((_, i) => `$${i + 2}`).join(',')})${purpose === 'email' ? ` AND "userId"=$${kinds.length + 2}` : ''}`,
            [email, ...kinds, ...(purpose === 'email' ? [userId] : [])]
        ))!;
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

    async find(tx: BackendTransaction, purpose: LinkPurpose, token: unknown): Promise<EmailLinkRecord | null> {
        if (typeof token !== 'string' || token.length > 128) return invalidAccountInput();
        return await queryOne<EmailLinkRecord>(
            tx,
            'SELECT email,"userId","expiresAt" FROM email_links WHERE hash=$1 AND purpose=$2 AND "expiresAt">$3',
            [digest(token), purpose, Date.now()]
        );
    }

    address(email: unknown): string {
        return normalizeEmail(email) ?? invalidAccountInput();
    }

    async ownerOf(tx: BackendTransaction, email: string): Promise<{ userId: string } | null> {
        return await queryOne<{ userId: string }>(tx, 'SELECT "userId" FROM account_emails WHERE email=$1', [email]);
    }

    actor(userId: string) {
        return { kind: 'client' as const, backendId: this.auth.store.backendId, userId };
    }
}
