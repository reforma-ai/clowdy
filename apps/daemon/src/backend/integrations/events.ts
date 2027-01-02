import { createHash } from 'node:crypto';
import {
    MAX_INTEGRATION_EVENT_AGE_MS,
    MAX_INTEGRATION_EVENT_BYTES,
    MAX_INTEGRATION_EVENTS_PER_MINUTE,
    repositoryIdentityOf,
} from '@clowdy/protocol';

import { pageKey } from '../automations/origin';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { BackendAuthRateLimiter } from '../http/rateLimit';
import { passBytes, readBytes } from '../http/validation';
import {
    type BackendIntegrations,
    connectedOf,
    connectionById,
    connectionOfAccount,
    type OpenConnection,
    plain,
} from './connections';

import type {
    IntegrationEvent,
    IntegrationModule,
    IntegrationReading,
    IntegrationShared,
    IntegrationSubject,
} from '@clowdy/integrations';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';

/** How many requests one sender may make to one address in a minute, before anything is known of them. */
const MAX_REQUESTS_PER_MINUTE = MAX_INTEGRATION_EVENTS_PER_MINUTE * 2;
/** The same for an address that all accounts of a service share: everything of that service comes from a few senders. */
const MAX_SHARED_REQUESTS_PER_MINUTE = MAX_REQUESTS_PER_MINUTE * 20;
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
        const common = this.integrations.modules.get(id)?.shared;
        if (common) return this.receiveShared(request, id, common, peer);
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
        return this.take(connection, request.headers, body);
    }

    /**
     * One address for every account of a service. The signature is that of the service, so it comes first, and only then is it asked whose event this is. Each account has its own
     * limit, whether somebody connected it or not.
     */
    private async receiveShared(
        request: Request,
        service: string,
        shared: IntegrationShared,
        peer: string
    ): Promise<Response> {
        this.requests.consume(digest(`${peer}\0${service}`), MAX_SHARED_REQUESTS_PER_MINUTE);
        const { headers } = request;
        const body = shared.isSigned(headers) ? await readBytes(request, MAX_INTEGRATION_EVENT_BYTES) : undefined;
        if (!body || !(await this.isTrue(() => shared.verify({ headers, body })))) {
            this.refused.consume(peer, MAX_REFUSED_PER_SENDER);
            throw new BackendError('unauthorized');
        }
        const account = this.read(() => shared.accountOf({ headers, body }));
        if (account === undefined) return Response.json({ ok: true });
        this.events.consume(`${service}\0${account}`, MAX_INTEGRATION_EVENTS_PER_MINUTE);
        const row = await this.store.db.read(tx => connectionOfAccount(tx, service, account));
        const connection = row && this.integrations.open(row);
        // Nobody connected it, which is no fault of the service.
        if (!connection || isText(connection)) return Response.json({ ok: true });
        return this.take(connection, headers, body);
    }

    private read<T>(work: () => T): T {
        try {
            return work();
        } catch (error) {
            console.error('An event could not be read', error instanceof Error ? error.name : 'unknown');
            throw new BackendError('invalid', 'The event cannot be read');
        }
    }

    /** Reads a genuine event and writes it down. */
    private async take(connection: OpenConnection, headers: Headers, body: Uint8Array): Promise<Response> {
        const { module, row } = connection;
        const reading = this.read(() => module.read({ headers, body }, connectedOf(connection)));
        if (reading.kind === 'answer') return answerOf(reading);
        if (reading.kind === 'event') await this.accept(row.id, readable(reading.event, module), body);
        return Response.json({ ok: true });
    }

    private async opened(id: string): Promise<OpenConnection | undefined> {
        const row = await this.store.db.read(tx => connectionById(tx, id));
        const connection = row && this.integrations.open(row);
        return !connection || isText(connection) ? undefined : connection;
    }

    private isGenuine(connection: OpenConnection, headers: Headers, body: Uint8Array): Promise<boolean> {
        return this.isTrue(() => connection.module.verify?.({ headers, body }, connectedOf(connection)));
    }

    private async isTrue(verify: () => unknown): Promise<boolean> {
        try {
            return (await this.integrations.call(async () => verify())) === true;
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
            // What the account of the connection wrote itself starts nothing (what it made is the work of a run), and neither does what nobody waits for.
            if ((event.by?.isOwn && !event.by.isAuthor) || !(await this.isAwaited(tx, id, event))) return false;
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

    /** Whether an automation listens, or a run may have made what it is about. One that works can say so a moment later. */
    private async isAwaited(tx: BackendTransaction, id: string, { on, subject }: IntegrationEvent): Promise<boolean> {
        const triggers = 'SELECT 1 FROM automation_event_triggers WHERE "connectionId"=$1 AND event=$2 LIMIT 1';
        if (await queryOne(tx, triggers, [id, on])) return true;
        const row = (await connectionById(tx, id))!;
        const module = this.integrations.modules.get(row.service);
        const isForChats =
            module?.reports?.includes(on) || module?.description.triggers.find(each => each.id === on)?.message;
        const page = isForChats && subject.url ? pageKey(subject.url) : undefined;
        if (page === undefined) return false;
        const maker = `SELECT 1 FROM automation_runs r JOIN spaces s ON s.id=r."spaceId" WHERE s."teamId"=$1 AND r."takenAt" IS NOT NULL
            AND (r."finishedAt" IS NULL OR r.id IN (SELECT "runId" FROM automation_run_links WHERE url=$2)) LIMIT 1`;
        return (await queryOne(tx, maker, [row.teamId, page])) !== null;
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
function readable(
    event: IntegrationEvent,
    { description, reports }: Pick<IntegrationModule, 'description' | 'reports'>
): IntegrationEvent | undefined {
    const trigger = description.triggers.find(({ id }) => id === event.on);
    if (!trigger && !reports?.includes(event.on)) return undefined;
    const { subject, by } = event;
    const isId = (id: unknown) => isText(id) && id !== '' && id.length <= MAX_ID && !/\p{Cc}/u.test(id);
    if (!isId(event.id) || !isId(subject.id) || !Number.isFinite(event.at) || (by && !isId(by.id)))
        throw new BackendError('invalid', 'The event cannot be read');
    const facts = (from: Record<string, string[]>) =>
        Object.fromEntries(
            (trigger?.conditions ?? []).map(({ id }) => [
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
        ...(isText(event.repository) && withRepository(event.repository)),
        facts: facts(event.facts),
        ...(event.before && { before: facts(event.before) }),
        ...(by && {
            by: {
                id: by.id,
                name: plain(by.name, MAX_TITLE) || by.id,
                ...(by.isOwn && { isOwn: true as const }),
                ...(by.isAuthor && { isAuthor: true as const }),
                ...(by.opened && { opened: true as const }),
            },
        }),
        ...(text && { text }),
        ...(isId(event.commit) && { commit: event.commit }),
    };
}

/** An address a person may click: `https` without a login in it. */
export function withUrl(text: string | undefined): { url?: string } {
    if (!text || text.length > MAX_URL || !URL.canParse(text)) return {};
    const url = new URL(text);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? { url: url.href } : {};
}

const withRepository = (address: string): Pick<IntegrationEvent, 'repository'> =>
    address.length <= MAX_URL && repositoryIdentityOf(address) !== undefined ? { repository: address } : {};

function withPlace({ place }: IntegrationSubject): Pick<IntegrationSubject, 'place'> {
    if (!place) return {};
    if (JSON.stringify(place).length > MAX_PLACE) throw new BackendError('invalid', 'The event cannot be read');
    return { place };
}
