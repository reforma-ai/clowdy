import { type KeyObject, sign } from 'node:crypto';

import { askTwice, PUSH_REQUEST_TIMEOUT_MS, PUSH_TTL_SECONDS, reportFailure } from './provider';

import type { PushAnswer, PushMessage, PushProvider, PushRemoval, PushResult, PushTarget } from './provider';

export interface FcmConfig {
    projectId: string;
    clientEmail: string;
    privateKey: KeyObject;
}

export interface FcmOptions {
    tokenUrl?: string;
    /** Where messages go, without a slash at the end. */
    apiUrl?: string;
    retryDelayMs?: number;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_URL = 'https://fcm.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** An access token is replaced this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Firebase Cloud Messaging, HTTP v1: https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages */
export class FcmProvider implements PushProvider {
    private access: { token: string; expiresAt: number } | undefined;
    private asking: Promise<string> | undefined;

    constructor(
        private readonly config: FcmConfig,
        private readonly options: FcmOptions = {}
    ) {}

    async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
        const answer = await askTwice(() => this.ask(target, message), this.options.retryDelayMs);
        if (answer.status === 200) return 'sent';
        if (answer.reason === 'UNREGISTERED') return 'gone';
        reportFailure('FCM', answer);
        return 'failed';
    }

    async remove(target: PushTarget, { chatIds, revision, machineId }: PushRemoval): Promise<PushResult> {
        if (!target.drawsStatus) return 'sent';
        const dataOf = (ids: string[]) => ({
            operation: 'remove',
            chatIds: JSON.stringify(ids),
            revision: String(revision),
            machineId,
        });
        const batches: string[][] = [];
        let batch: string[] = [];
        for (const id of chatIds) {
            const next = [...batch, id];
            if (batch.length && (next.length > 100 || Buffer.byteLength(JSON.stringify(dataOf(next))) > 3500)) {
                batches.push(batch);
                batch = [];
            }
            batch.push(id);
        }
        if (batch.length) batches.push(batch);
        // Use the actual UTF-8 size, keeping room below FCM's 4096-byte data limit.
        for (const ids of batches) {
            const answer = await askTwice(
                () =>
                    this.request(target, {
                        data: dataOf(ids),
                        android: { priority: 'NORMAL', ttl: '2419200s' },
                    }),
                this.options.retryDelayMs
            );
            if (answer.reason === 'UNREGISTERED') return 'gone';
            if (answer.status !== 200) {
                reportFailure('FCM', answer);
                return 'failed';
            }
        }
        return 'sent';
    }

    private async ask(
        target: PushTarget,
        { title, body, data, sound, kind, spaceName, revision, eventId, ttlSeconds }: PushMessage
    ): Promise<PushAnswer> {
        return this.request(target, {
            ...(!target.drawsStatus && { notification: { title, body } }),
            data: target.drawsStatus
                ? {
                      ...data,
                      title,
                      body,
                      kind,
                      space: spaceName ?? '',
                      sound: String(sound),
                      ...(revision !== undefined && { operation: 'show', revision: String(revision) }),
                      ...(eventId && { eventId }),
                  }
                : data,
            android: {
                priority: 'HIGH',
                ttl: `${ttlSeconds ?? PUSH_TTL_SECONDS}s`,
                ...(!target.drawsStatus && {
                    notification: {
                        tag: data.chatId,
                        channel_id: sound ? 'chat-activity' : 'chat-activity-silent',
                        ...(sound && { sound: 'default' }),
                    },
                }),
            },
        });
    }

    private async request(target: PushTarget, payload: Record<string, unknown>): Promise<PushAnswer> {
        const access = await this.accessToken();
        const response = await fetch(
            `${this.options.apiUrl ?? API_URL}/v1/projects/${this.config.projectId}/messages:send`,
            {
                method: 'POST',
                headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
                body: JSON.stringify({
                    message: {
                        token: target.token,
                        ...payload,
                    },
                }),
                signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
            }
        );
        if (response.ok) {
            await response.body?.cancel();
            return { status: 200 };
        }
        const isRefused = response.status === 401;
        // Another push may have a new one already.
        if (isRefused && this.access?.token === access) this.access = undefined;
        const error = ((await response.json().catch(() => null)) as FcmErrorBody | null)?.error;
        const details = Array.isArray(error?.details) ? error.details : [];
        const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
        return {
            status: response.status,
            reason: details.find(detail => typeof detail?.errorCode === 'string')?.errorCode ?? error?.status,
            ...(retryAfter >= 0 && { retryAfterMs: retryAfter * 1000 }),
            isRenewed: isRefused,
        };
    }

    private async accessToken(): Promise<string> {
        if (this.access && this.access.expiresAt > Date.now()) return this.access.token;
        this.asking ??= this.requestAccessToken().finally(() => {
            this.asking = undefined;
        });
        return this.asking;
    }

    /** A JWT of the service account for an access token: https://developers.google.com/identity/protocols/oauth2/service-account */
    private async requestAccessToken(): Promise<string> {
        const now = Math.floor(Date.now() / 1000);
        const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
            iss: this.config.clientEmail,
            scope: SCOPE,
            aud: TOKEN_URL,
            iat: now,
            exp: now + 3600,
        })}`;
        const signature = sign('sha256', Buffer.from(unsigned), this.config.privateKey).toString('base64url');
        const response = await fetch(this.options.tokenUrl ?? TOKEN_URL, {
            method: 'POST',
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion: `${unsigned}.${signature}`,
            }),
            signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
        });
        const answer = (await response.json().catch(() => null)) as {
            access_token?: unknown;
            expires_in?: unknown;
        } | null;
        if (!response.ok || typeof answer?.access_token !== 'string') throw new FcmSignInError();
        const lifetime = Number(answer.expires_in) * 1000 || 0;
        this.access = { token: answer.access_token, expiresAt: Date.now() + lifetime - TOKEN_MARGIN_MS };
        return answer.access_token;
    }
}

class FcmSignInError extends Error {
    override readonly name = 'FcmSignInError';
}

interface FcmErrorBody {
    error?: { status?: string; details?: ({ errorCode?: string } | null)[] };
}
