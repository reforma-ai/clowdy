import { createHash, type KeyObject, sign } from 'node:crypto';
import { type ClientHttp2Session, connect } from 'node:http2';

import { askTwice, PUSH_REQUEST_TIMEOUT_MS, PUSH_TTL_SECONDS, reportFailure } from './provider';

import type { PushAnswer, PushMessage, PushProvider, PushResult, PushTarget } from './provider';

export interface ApnsConfig {
    key: KeyObject;
    keyId: string;
    teamId: string;
}

export interface ApnsOptions {
    origin?: string;
    retryDelayMs?: number;
}

const ORIGIN = 'https://api.push.apple.com';
/** Apple takes a provider token for an hour and refuses a new one more often than every 20 minutes. */
const TOKEN_LIFETIME_MS = 50 * 60_000;
const TOKEN_MIN_AGE_MS = 20 * 60_000;
const MAX_ANSWER_LENGTH = 4096;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Apple Push Notification service: https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 * It speaks HTTP/2 only, which Bun's `fetch` does not, so this is `node:http2` with one connection for all pushes.
 */
export class ApnsProvider implements PushProvider {
    private session: ClientHttp2Session | undefined;
    private provider: { token: string; at: number } | undefined;

    constructor(
        private readonly config: ApnsConfig,
        private readonly options: ApnsOptions = {}
    ) {}

    async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
        const answer = await askTwice(() => this.ask(target, message), this.options.retryDelayMs);
        if (answer.status === 200) return 'sent';
        if (answer.status === 410 || (answer.status === 400 && answer.reason === 'BadDeviceToken')) return 'gone';
        reportFailure('APNs', answer);
        return 'failed';
    }

    close(): void {
        this.session?.destroy();
        this.session = undefined;
    }

    private connection(): ClientHttp2Session {
        if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
        const session = connect(this.options.origin ?? ORIGIN);
        const forget = () => {
            if (this.session === session) this.session = undefined;
        };
        session.on('error', forget);
        session.on('goaway', forget);
        session.on('close', forget);
        this.session = session;
        return session;
    }

    private ask(
        target: PushTarget,
        { title, body, data, sound, kind, spaceName, ttlSeconds }: PushMessage
    ): Promise<PushAnswer> {
        return new Promise((resolve, reject) => {
            const session = this.connection();
            const token = this.providerToken();
            const request = session.request({
                ':method': 'POST',
                ':path': `/3/device/${target.token}`,
                authorization: `bearer ${token}`,
                'content-type': 'application/json',
                'apns-topic': target.appId,
                'apns-push-type': 'alert',
                'apns-priority': '10',
                'apns-expiration': String(Math.floor(Date.now() / 1000) + (ttlSeconds ?? PUSH_TTL_SECONDS)),
                // At most 64 bytes, and a chat ID may be longer.
                'apns-collapse-id': createHash('sha256').update(data.chatId).digest('base64url'),
            });
            let status = 0;
            let answer = '';
            const timer = setTimeout(() => {
                // The connection may be dead without having said so: the next push opens another.
                if (this.session === session) this.session = undefined;
                session.destroy();
                reject(new DOMException('APNs did not answer', 'TimeoutError'));
            }, PUSH_REQUEST_TIMEOUT_MS);
            request.setEncoding('utf8');
            request.on('response', headers => {
                status = Number(headers[':status']);
            });
            request.on('data', (chunk: string) => {
                if (answer.length < MAX_ANSWER_LENGTH) answer += chunk;
            });
            request.on('error', error => {
                clearTimeout(timer);
                reject(error);
            });
            request.on('close', () => {
                clearTimeout(timer);
                if (status) {
                    const reason = reasonOf(answer);
                    resolve({ status, reason, isRenewed: reason === 'ExpiredProviderToken' && this.renew(token) });
                } else reject(new Error('APNs closed the connection'));
            });
            const isChat = kind !== 'ssh-approval';
            request.end(
                JSON.stringify({
                    aps: {
                        alert: { title, body, ...(spaceName && { subtitle: spaceName }) },
                        ...(sound && { sound: 'default' }),
                        ...(isChat && { 'mutable-content': 1 }),
                    },
                    ...data,
                    kind,
                    ...(spaceName && { space: spaceName }),
                })
            );
        });
    }

    /** Whether there is, or may be, a newer token than the one Apple refused. */
    private renew(refused: string): boolean {
        if (this.provider?.token === refused && Date.now() - this.provider.at >= TOKEN_MIN_AGE_MS)
            this.provider = undefined;
        return this.provider?.token !== refused;
    }

    private providerToken(): string {
        const now = Date.now();
        if (this.provider && now - this.provider.at < TOKEN_LIFETIME_MS) return this.provider.token;
        const unsigned = `${encode({ alg: 'ES256', kid: this.config.keyId })}.${encode({
            iss: this.config.teamId,
            iat: Math.floor(now / 1000),
        })}`;
        const signature = sign('sha256', Buffer.from(unsigned), { key: this.config.key, dsaEncoding: 'ieee-p1363' });
        this.provider = { token: `${unsigned}.${signature.toString('base64url')}`, at: now };
        return this.provider.token;
    }
}

function reasonOf(answer: string): string | undefined {
    try {
        const { reason } = JSON.parse(answer) as { reason?: unknown };
        return typeof reason === 'string' ? reason : undefined;
    } catch {
        return undefined;
    }
}
