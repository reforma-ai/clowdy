import * as messages from '@clowdy/i18n/messages';

import type { MailLocale } from './locale';
import type { BackendMailMessage } from './mail';
/**
 * The HTML part of a public-account mail, ported from Reforma's transactional letter (`transactional.hbs`): the same
 * layout, type and colors, with Clowdy's name and icon. It loads nothing remote: no web font, no tracking, and the icon
 * travels with the mail as a related part (`MAIL_LOGO_CID`). Every value is escaped; links are built by the caller from
 * the configured public origin.
 */

/** Content-ID of the inline icon; the mailer attaches it only to mail whose HTML names it. */
export const MAIL_LOGO_CID = 'logo@clowdy';

export interface BackendLetterDetail {
    label: string;
    value: string;
}

export interface BackendLetter {
    subject: string;
    headline: string;
    lead: string;
    /** A one-time code shown in a large block. */
    code?: string;
    /** Key-value detail rows shown in a subtle summary block. */
    details?: readonly BackendLetterDetail[];
    /** A button, followed by the same link written out. */
    action?: { title: string; url: string };
    note: string;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ESCAPES[char]!);

const FONT = "Onest,'Segoe UI',Helvetica,Arial,sans-serif";
const SMOOTH = '-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;';

/** The letter as one HTML document; `publicOrigin` is the canonical origin, used for the header and the sign-in link. */
export function renderLetterHtml(letter: BackendLetter, publicOrigin: string, locale: MailLocale = 'en'): string {
    const e = escapeHtml;
    const home = `${publicOrigin}/`;
    const login = `${publicOrigin}/login`;
    const preheader = letter.code ? messages.emails_code_preheader({ code: letter.code }, { locale }) : letter.lead;
    const longCode = Boolean(letter.code && letter.code.length > 6);
    const code = letter.code
        ? `
                            <p style="margin:24px 0 0;padding:16px 12px;border-radius:10px;background:#f0ece8;font-family:${FONT};font-size:${longCode ? 24 : 32}px;line-height:${longCode ? 32 : 36}px;font-weight:600;letter-spacing:${longCode ? 4 : 8}px;text-align:center;color:#191715;">${e(letter.code)}</p>`
        : '';
    const detailRows = letter.details?.filter(item => item.value.trim() !== '') ?? [];
    const details = detailRows.length
        ? `
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;border-collapse:collapse;">
                                <tr>
                                    <td style="padding:12px 16px;border-radius:10px;background:#f0ece8;">
                                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${detailRows
                                            .map(
                                                row => `
                                            <tr>
                                                <td style="width:1%;padding:4px 20px 4px 0;font-family:${FONT};font-size:12px;line-height:16px;font-weight:400;color:#6e6862;vertical-align:top;white-space:nowrap;">${e(row.label)}</td>
                                                <td style="padding:4px 0;font-family:${FONT};font-size:12px;line-height:16px;font-weight:600;color:#191715;vertical-align:top;overflow-wrap:anywhere;">${e(row.value)}</td>
                                            </tr>`
                                            )
                                            .join('')}
                                        </table>
                                    </td>
                                </tr>
                            </table>`
        : '';
    const action = letter.action
        ? `
                            <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px;border-collapse:collapse;">
                                <tr>
                                    <td class="action" bgcolor="#191715" style="border-radius:10px;background:#191715;">
                                        <a class="action" href="${e(letter.action.url)}" style="display:inline-block;height:36px;padding:0 14px;border-radius:10px;background:#191715;font-family:${FONT};font-size:13px;line-height:36px;font-weight:400;color:#f8f7f5;text-decoration:none;">${e(letter.action.title)}</a>
                                    </td>
                                </tr>
                            </table>
                            <p style="margin:16px 0 0;font-family:${FONT};font-size:12px;line-height:16px;font-weight:400;color:#282522;">
                                ${e(messages.emails_paste({}, { locale }))}<br>
                                <a class="link" href="${e(letter.action.url)}" style="color:#191715;text-decoration:underline;overflow-wrap:anywhere;">${e(letter.action.url)}</a>
                            </p>`
        : '';
    const note = letter.note
        ? `
                            <p style="margin:24px 0 0;font-family:${FONT};font-size:12px;line-height:16px;font-weight:400;color:#282522;">${e(letter.note)}</p>`
        : '';
    return `<!DOCTYPE html>
<html lang="${locale}">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="supported-color-schemes" content="light">
    <title>${e(letter.subject)}</title>
    <style>
        body, table, td, p, h1, a {
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
        }
        a.action:hover,
        td.action:hover,
        td.action:hover a.action {
            background: #282522 !important;
            background-color: #282522 !important;
        }
        a.signin:hover {
            background: #e9e5df !important;
            background-color: #e9e5df !important;
        }
        a.link:hover {
            color: #d97348 !important;
        }
        a.logo:hover {
            opacity: 0.6;
        }
    </style>
</head>
<body style="margin:0;padding:0;background:#f0ece8;color:#191715;${SMOOTH}">
    <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${e(preheader)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0ece8;border-collapse:collapse;">
        <tr>
            <td align="center" style="padding:64px 16px 32px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;border-collapse:collapse;">
                    <tr>
                        <td style="padding:0 0 24px;font-family:${FONT};${SMOOTH}">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
                                <tr>
                                    <td valign="middle" align="left">
                                        <a class="logo" href="${e(home)}" style="text-decoration:none;color:#191715;">
                                            <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
                                                <tr>
                                                    <td valign="middle" style="padding:0 8px 0 0;"><img src="cid:${MAIL_LOGO_CID}" width="24" height="24" alt="" style="display:block;border:0;outline:none;text-decoration:none;border-radius:6px;"></td>
                                                    <td valign="middle" style="font-family:${FONT};font-size:16px;line-height:24px;font-weight:600;color:#191715;">Clowdy</td>
                                                </tr>
                                            </table>
                                        </a>
                                    </td>
                                    <td valign="middle" align="right">
                                        <a class="signin" href="${e(login)}" style="display:inline-block;height:30px;padding:0 10px;border-radius:8px;background:#ffffff;box-shadow:0 0 0 1px #e9e5df;font-family:${FONT};font-size:12px;line-height:30px;font-weight:400;color:#282522;text-decoration:none;">${e(messages.emails_signin({}, { locale }))}</a>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="background:#ffffff;border-radius:12px;box-shadow:0 0 0 1px #e9e5df;padding:32px;font-family:${FONT};text-align:left;${SMOOTH}">
                            <h1 style="margin:0;font-family:${FONT};font-size:24px;line-height:28px;font-weight:600;letter-spacing:0;color:#191715;">${e(letter.headline)}</h1>
                            <p style="margin:8px 0 0;font-family:${FONT};font-size:13px;line-height:18px;font-weight:400;color:#191715;overflow-wrap:anywhere;">${e(letter.lead)}</p>${code}${details}${action}${note}
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>
`;
}

/** Preserve the English plain-text copy and build translated text and HTML alternatives from the letter. */
export function renderLetterMessage(
    to: string,
    englishText: string,
    letter: BackendLetter,
    publicOrigin?: string,
    locale: MailLocale = 'en'
): BackendMailMessage {
    const detailRows = letter.details?.filter(item => item.value.trim() !== '') ?? [];
    const detailsText = detailRows.length
        ? detailRows.map(item => `${item.label}: ${item.value}`).join('\n')
        : undefined;
    const text =
        locale === 'en'
            ? englishText
            : [letter.headline, letter.lead, letter.code, detailsText, letter.action?.url, letter.note]
                  .filter(Boolean)
                  .join('\n\n');
    return {
        to,
        subject: letter.subject,
        text,
        ...(publicOrigin && { html: renderLetterHtml(letter, publicOrigin, locale) }),
    };
}
