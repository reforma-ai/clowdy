import type { BackendPushData, BackendPushKind, BackendPushRegistration } from '@clowdy/protocol';

export type PushPlatform = BackendPushRegistration['platform'];

export interface PushTarget {
    appId: string;
    token: string;
    drawsStatus?: boolean | number;
}

export interface PushMessage {
    title: string;
    body: string;
    data: BackendPushData;
    sound: boolean;
    kind: BackendPushKind;
    spaceName?: string;
    revision?: number;
    eventId?: string;
    /** How long the provider keeps trying, `PUSH_TTL_SECONDS` when not given. */
    ttlSeconds?: number;
}

export interface PushRemoval {
    chatIds: string[];
    revision: number;
    machineId: string;
}

/** `gone`: the token leads to no phone any more, so its registration goes too. */
export type PushResult = 'sent' | 'gone' | 'failed';

export interface PushProvider {
    /** Never throws: a push that failed is dropped. */
    send(target: PushTarget, message: PushMessage): Promise<PushResult>;
    /** Android only, normal-priority silent data. Never sent to an app without the drawing capability. */
    remove?(target: PushTarget, removal: PushRemoval): Promise<PushResult>;
    close?(): void;
}

/** A push that is late is worth nothing. */
export const PUSH_TTL_SECONDS = 3600;
export const PUSH_REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 10_000;

export interface PushAnswer {
    status: number;
    /** The provider's own error code. */
    reason?: string;
    retryAfterMs?: number;
    /** The provider refused an expired credential, and there is another one now. */
    isRenewed?: boolean;
}

/** Asks once more when the provider is busy, broken or did not answer, or when its credential was renewed. */
export async function askTwice(ask: () => Promise<PushAnswer>, retryDelayMs = RETRY_DELAY_MS): Promise<PushAnswer> {
    const attempt = () =>
        ask().catch(
            // The text of a network error can hold the address, and with it the token.
            (error): PushAnswer => ({ status: 503, reason: error instanceof Error ? error.name : 'unknown' })
        );
    const answer = await attempt();
    if (answer.isRenewed) return attempt();
    if (answer.status !== 429 && answer.status < 500) return answer;
    await Bun.sleep(Math.min(answer.retryAfterMs ?? retryDelayMs, MAX_RETRY_DELAY_MS));
    return attempt();
}

/** Only a status and a code: never the token, the title or the provider's sentence, which can quote them. */
export function reportFailure(provider: string, { status, reason }: PushAnswer): void {
    const code = reason && /^\w{1,60}$/.test(reason) ? ` ${reason}` : '';
    console.warn(`A push through ${provider} failed: ${status}${code}`);
}
