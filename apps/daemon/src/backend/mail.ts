import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nodemailer from 'nodemailer';

import type { BackendMailConfig } from './publicAuthConfig';

export interface BackendMailMessage {
    to: string;
    subject: string;
    text: string;
}
/** Sends one plain-text message; throws when the message was not accepted. */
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
        ...(transport.auth && { auth: transport.auth }),
    });
    return {
        async send(message) {
            await smtp.sendMail({ from, to: message.to, subject: message.subject, text: message.text });
        },
        async verify() {
            await smtp.verify();
        },
    };
}
