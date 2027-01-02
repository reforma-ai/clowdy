import { createHash } from 'node:crypto';
import {
    MAX_INTEGRATION_EVENT_AGE_MS,
    MAX_INTEGRATION_EVENT_BYTES,
    MAX_INTEGRATION_EVENTS_PER_MINUTE,
} from '@clowdy/protocol';

import { queryOne } from '../database';
import { BackendError } from '../errors';
import { BackendAuthRateLimiter } from '../http/rateLimit';
import { passBytes, readBytes } from '../http/validation';
import { type BackendIntegrations, connectedOf, connectionById, type OpenConnection, plain } from './connections';

import type { IntegrationEvent, IntegrationReading, IntegrationSubject } from '@clowdy/integrations';
import type { IntegrationDescription } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';

/** How many requests one sender may make to one address in a minute, before anything is known of them. */
const MAX_REQUESTS_PER_MINUTE = MAX_INTEGRATION_EVENTS_PER_MINUTE * 2;
/** Refused requests of one sender to all addresses together. Genuine ones do not count, since a service can share its address with strangers. */
export const MAX_REFUSED_PER_SENDER = MAX_INTEGRATION_EVENTS_PER_MINUTE * 10;
/** The clock of a service can be a little ahead. */
const MAX_AHEAD_MS = 5 * 60_000;
/** How long Cloud knows that an event was here, far longer than it takes an old one. */
const KEPT_MS = 24 * 60 * 60_000;
const CLEAN_UP_STEP = 500;
const MAX_ID = 300;
const MAX_TITLE = 300;
const MAX_TEXT = 4000;
const MAX_URL = 2048;
const MAX_FACTS = 1000;
const MAX_PLACE = 2000;

const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const isText = (value: unknown): value is string => typeof value === 'string';

/**
 * Takes what services send. The order is the protection: how often, how large, who sent it by the signature over the body as it came, and only then what it says. What is
 * accepted is written down before the service hears of it, and the work comes after the answer.
 */
export class IntegrationEvents {
    /** Apart from the addresses, since a sender who makes up new ones would push itself out of it. */
    private readonly refused = new BackendAuthRateLimiter();
    private readonly requests = new BackendAuthRateLimiter();
    private readonly events = new BackendAuthRateLimiter();

    constructor(
        private readonly store: BackendStore,
        private readonly integrations: BackendIntegrations,
        /** Something was accepted that can start automations. */
        private readonly onAccepted: () => void,
        private readonly now: () => number = Date.now
    ) {}

    async receive(request: Request, id: string, peer: string): Promise<Response> {
        // Without a service there is nobody to hear, so nothing of it is looked at.
        if (this.integrations.modules.size === 0) throw new BackendError('unauthorized');
        this.requests.consume(digest(`${peer}\0${id}`), MAX_REQUESTS_PER_MINUTE);
        const connection = await this.opened(id);
        // Whoever asks learns nothing about which of the two it was, also by the size. What is for nobody is not kept in memory for that.
        if (!connection) {
            this.refused.consume(peer, MAX_REFUSED_PER_SENDER);
            await passBytes(request, MAX_INTEGRATION_EVENT_BYTES);
            throw new BackendError('unauthorized');
        }
        const body = await readBytes(request, MAX_INTEGRATION_EVENT_BYTES);
        if (!(await this.isGenuine(connection, request.headers, body))) {
            this.refused.consume(peer, MAX_REFUSED_PER_SENDER);
            throw new BackendError('unauthorized');
        }
        this.events.consume(id, MAX_INTEGRATION_EVENTS_PER_MINUTE);

        const { module } = connection;
        let reading: IntegrationReading;
        try {
            reading = module.read({ headers: request.headers, body }, connectedOf(connection));
        } catch (error) {
            console.error('An event could not be read', error instanceof Error ? error.name : 'unknown');
            throw new BackendError('invalid', 'The event cannot be read');
        }
        if (reading.kind === 'answer') return answerOf(reading);
        if (reading.kind === 'event') await this.accept(id, readable(reading.event, module.description), body);
        return Response.json({ ok: true });
    }

    private async opened(id: string): Promise<OpenConnection | undefined> {
        const row = await this.store.db.read(tx => connectionById(tx, id));
        const connection = row && this.integrations.open(row);
        return !connection || isText(connection) ? undefined : connection;
    }

    private async isGenuine(connection: OpenConnection, headers: Headers, body: Uint8Array): Promise<boolean> {
        try {
            const answer: unknown = await this.integrations.call(async () =>
                connection.module.verify({ headers, body }, connectedOf(connection))
            );
            return answer === true;
        } catch {
            return false;
        }
    }

    private async accept(id: string, event: IntegrationEvent | undefined, body: Uint8Array): Promise<void> {
        if (!event) return;
        const now = this.now();
        if (event.at < now - MAX_INTEGRATION_EVENT_AGE_MS) throw new BackendError('invalid', 'The event is too old');
        if (event.at > now + MAX_AHEAD_MS) throw new BackendError('invalid', 'The event is from the future');
        const isNew = await this.store.db.write(async tx => {
            await tx.execute('UPDATE integration_connections SET "lastEventAt"=$2 WHERE id=$1', [id, now]);
            // What the account of the connection wrote itself starts nothing, and neither does what nobody waits for.
            if (event.by?.isOwn || !(await isAwaited(tx, id, event.on))) return false;
            // The ID of a delivery may not be signed, so one body counts once under any ID.
            const made = await tx.execute(
                `INSERT INTO integration_events ("connectionId", position, "deliveryId", "bodyHash", "subjectId", event, "receivedAt", "tryAt")
                 SELECT $1, COALESCE((SELECT MAX(position) FROM integration_events WHERE "connectionId"=$1), 0)+1, $2, $3, $4, $5, CAST($6 AS BIGINT), CAST($6 AS BIGINT)
                 FROM integration_connections WHERE id=$1 ON CONFLICT DO NOTHING`,
                [id, event.id, digest(body), event.subject.id, JSON.stringify(event), now]
            );
            return made > 0;
        });
        if (isNew) this.onAccepted();
    }

    /* -------------------------------- Cleanup ------------------------------- */

    async hasOld(tx: BackendTransaction): Promise<boolean> {
        return (
            (await queryOne(tx, 'SELECT 1 FROM integration_events WHERE "receivedAt"<$1 LIMIT 1', [
                this.now() - KEPT_MS,
            ])) !== null
        );
    }

    async removeOld(tx: BackendTransaction): Promise<void> {
        await tx.execute(
            `DELETE FROM integration_events WHERE ("connectionId", position) IN
                (SELECT "connectionId", position FROM integration_events WHERE "receivedAt"<$1 LIMIT ${CLEAN_UP_STEP})`,
            [this.now() - KEPT_MS]
        );
    }
}

const isAwaited = async (tx: BackendTransaction, id: string, on: string) =>
    (await queryOne(tx, 'SELECT 1 FROM automation_event_triggers WHERE "connectionId"=$1 AND event=$2 LIMIT 1', [
        id,
        on,
    ])) !== null;

/** What a module may have sent back is plain text, so a browser runs nothing of it. */
function answerOf({ body }: Extract<IntegrationReading, { kind: 'answer' }>): Response {
    return new Response(body, {
        headers: {
            'content-type': 'text/plain',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
        },
    });
}

/** Bounds what a module read, since strangers wrote most of it. An event that the service is not described with starts nothing. */
function readable(event: IntegrationEvent, { triggers }: IntegrationDescription): IntegrationEvent | undefined {
    const trigger = triggers.find(({ id }) => id === event.on);
    if (!trigger) return undefined;
    const { subject, by } = event;
    const isId = (id: unknown) => isText(id) && id !== '' && id.length <= MAX_ID && !/\p{Cc}/u.test(id);
    if (!isId(event.id) || !isId(subject.id) || !Number.isFinite(event.at) || (by && !isId(by.id)))
        throw new BackendError('invalid', 'The event cannot be read');
    const facts = (from: Record<string, string[]>) =>
        Object.fromEntries(
            trigger.conditions.map(({ id }) => [
                id,
                (Object.hasOwn(from, id) ? from[id]! : []).filter(isText).slice(0, MAX_FACTS),
            ])
        );
    const text = event.text?.trim().slice(0, MAX_TEXT);
    return {
        id: event.id,
        at: Math.floor(event.at),
        on: event.on,
        subject: {
            id: subject.id,
            title: plain(subject.title, MAX_TITLE) || subject.id,
            ...withUrl(subject.url),
            ...withPlace(subject),
        },
        facts: facts(event.facts),
        ...(event.before && { before: facts(event.before) }),
        ...(by && {
            by: {
                id: by.id,
                name: plain(by.name, MAX_TITLE) || by.id,
                ...(by.isOwn && { isOwn: true as const }),
                ...(by.opened && { opened: true as const }),
            },
        }),
        ...(text && { text }),
    };
}

/** An address a person may click: `https` without a login in it. */
export function withUrl(text: string | undefined): { url?: string } {
    if (!text || text.length > MAX_URL || !URL.canParse(text)) return {};
    const url = new URL(text);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? { url: url.href } : {};
}

function withPlace({ place }: IntegrationSubject): Pick<IntegrationSubject, 'place'> {
    if (!place) return {};
    if (JSON.stringify(place).length > MAX_PLACE) throw new BackendError('invalid', 'The event cannot be read');
    return { place };
}
