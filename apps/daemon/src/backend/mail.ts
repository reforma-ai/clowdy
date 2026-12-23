import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';

import { MAIL_LOGO_CID } from './mailLetter';
import { MAIL_LOGO_PNG_BASE64 } from './mailLogo';

import type { BackendMailConfig } from './publicAuthConfig';

export interface BackendMailMessage {
    to: string;
    subject: string;
    /** The plain-text body, always sent; the whole message for clients that do not show HTML. */
    text: string;
    /** The HTML alternative (`renderLetterHtml`); its inline icon travels with it as a related part. */
    html?: string;
}
/** Sends one message, plain text with an optional HTML alternative; throws when the message was not accepted. */
export interface BackendMailer {
    send(message: BackendMailMessage): Promise<void>;
    /** Connects and authenticates without sending, so a wrong setting shows at startup rather than at the first mail. */
    verify?(): Promise<void>;
}

export function createBackendMailer(config: BackendMailConfig): BackendMailer {
    const { transport, from } = config;
    if (transport.kind === 'file') {
        mkdirSync(transport.directory, { recursive: true, mode: 0o700 });
        return {
            async send(message) {
                const name = `${Date.now()}-${randomBytes(4).toString('hex')}.json`;
                writeFileSync(join(transport.directory, name), JSON.stringify({ from, ...message }), {
                    mode: 0o600,
                    flag: 'wx',
                });
            },
        };
    }
    const smtp = nodemailer.createTransport({
        host: transport.host,
        port: transport.port,
        secure: transport.tls === 'implicit',
        requireTLS: transport.tls === 'starttls',
        ignoreTLS: transport.tls === 'none',
        tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
        ...(transport.auth && { auth: { user: transport.auth.user, pass: transport.auth.password } }),
    });
    return {
        async send(message) {
            const { to, subject, text, html } = message;
            await smtp.sendMail({
                from,
                to,
                subject,
                text,
                ...(html && {
                    html,
                    ...(html.includes(`cid:${MAIL_LOGO_CID}`) && {
                        attachments: [
                            {
                                filename: 'clowdy.png',
                                content: Buffer.from(MAIL_LOGO_PNG_BASE64, 'base64'),
                                contentType: 'image/png',
                                cid: MAIL_LOGO_CID,
                                contentDisposition: 'inline' as const,
                            },
                        ],
                    }),
                }),
            });
        },
        async verify() {
            await smtp.verify();
        },
    };
}
