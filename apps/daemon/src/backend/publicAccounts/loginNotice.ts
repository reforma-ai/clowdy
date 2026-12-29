import * as messages from '@clowdy/i18n/messages';
import { describeClientAgent } from '@clowdy/protocol';

import { queryOne } from '../database';
import { MAILS_PER_MINUTE, type PublicAccountRuntime } from './context';

import type { MailLocale } from '../locale';
import type { BackendLetterDetail } from '../mailLetter';

export type BackendLoginMethod = 'password' | 'google' | 'github' | 'desktop';

export interface BackendLoginNoticeInput {
    method: BackendLoginMethod;
    userAgent?: string | null;
    ip?: string;
    at?: number;
}

function normalizeDisplayIp(ip?: string): string | undefined {
    const trimmed = ip?.trim().replace(/^::ffff:/i, '');
    if (!trimmed || trimmed === 'unknown') return undefined;
    return trimmed;
}

function formatDeviceLabel(method: BackendLoginMethod, userAgent?: string | null): string | undefined {
    if (!userAgent) return undefined;
    const { browser, platform } = describeClientAgent(userAgent);
    if (method === 'desktop') return platform;
    return [browser, platform].filter(Boolean).join(', ') || undefined;
}

function formatUtcTime(at: number): string {
    const iso = new Date(at).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function methodDisplay(method: BackendLoginMethod, locale: MailLocale): string {
    if (method === 'password') return messages.emails_login_method_password({}, { locale });
    if (method === 'google') return 'Google';
    if (method === 'github') return 'GitHub';
    return 'Clowdy Desktop';
}

function buildLoginDetails(
    method: BackendLoginMethod,
    device: string | undefined,
    ip: string | undefined,
    timestamp: string,
    locale: MailLocale
): BackendLetterDetail[] {
    return [
        { label: messages.emails_login_method_label({}, { locale }), value: methodDisplay(method, locale) },
        ...(device ? [{ label: messages.emails_login_device_label({}, { locale }), value: device }] : []),
        ...(ip ? [{ label: messages.emails_login_ip_label({}, { locale }), value: ip }] : []),
        { label: messages.emails_login_time_label({}, { locale }), value: timestamp },
    ];
}

/** Sends a security alert to the account's verified email after a new browser or Desktop sign-in. */
export async function sendLoginNotification(
    runtime: PublicAccountRuntime,
    origin: string,
    userId: string,
    input: BackendLoginNoticeInput,
    locale?: MailLocale
): Promise<void> {
    if (!runtime.capabilities(origin).emailVerification) return;
    const mailer = runtime.require(origin, 'mail');
    const resolved = await runtime.db.write(async tx => {
        if (!(await runtime.auth.store.isActiveUser(tx, userId))) return undefined;
        const row = await queryOne<{ email: string }>(tx, 'SELECT email FROM account_emails WHERE "userId"=$1', [
            userId,
        ]);
        if (!row) return undefined;
        if (
            !(await runtime.auth.reserveIn(tx, [
                [`login-mail:${userId}`, 10],
                ['mail-global', MAILS_PER_MINUTE],
            ]))
        )
            return undefined;
        const mailLocale = locale ?? (await runtime.auth.store.preferredLocale(tx, userId)) ?? 'en';
        return { address: row.email, locale: mailLocale };
    });
    if (!resolved) return;

    const device = formatDeviceLabel(input.method, input.userAgent);
    const ip = normalizeDisplayIp(input.ip);
    const timestamp = formatUtcTime(input.at ?? Date.now());
    const sessionsUrl = `${runtime.config.publicOrigin}/account`;

    const enDetails = buildLoginDetails(input.method, device, ip, timestamp, 'en');
    const englishText = [
        messages.emails_login_lead({}, { locale: 'en' }),
        enDetails.map(item => `${item.label}: ${item.value}`).join('\n'),
        `${messages.emails_login_action({}, { locale: 'en' })}: ${sessionsUrl}`,
        messages.emails_login_note({}, { locale: 'en' }),
    ].join('\n\n');

    const mailLocale = resolved.locale;
    const message = runtime.letter(
        resolved.address,
        englishText,
        {
            subject: messages.emails_login_subject({}, { locale: mailLocale }),
            headline: messages.emails_login_headline({}, { locale: mailLocale }),
            lead: messages.emails_login_lead({}, { locale: mailLocale }),
            details: buildLoginDetails(input.method, device, ip, timestamp, mailLocale),
            action: { title: messages.emails_login_action({}, { locale: mailLocale }), url: sessionsUrl },
            note: messages.emails_login_note({}, { locale: mailLocale }),
        },
        mailLocale
    );
    runtime.send(mailer, message);
}
