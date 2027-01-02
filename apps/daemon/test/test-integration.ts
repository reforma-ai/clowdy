import { createHmac, timingSafeEqual } from 'node:crypto';
import { IntegrationError, type IntegrationEvent, type IntegrationModule } from '@clowdy/integrations';

import { type AutomationStoreFixture, automationStore, type Dialect } from './automation-store-fixture';

import type {
    AutomationDetail,
    AutomationDocument,
    AutomationEventTrigger,
    IntegrationConnection,
} from '@clowdy/protocol';

const words = (text: string) => ({ en: text, es: text, ru: text });

/** The service behind the module, which no test reaches over a network. */
export interface Courier {
    team: Set<string>;
    /** What `isOnTeam` does instead of an answer. */
    onTeam?: (person: string) => Promise<boolean>;
    asked: string[];
    replies: { text: string; subject: string; place: unknown; token: string }[];
    reply?: () => Promise<{ url?: string }>;
    connect?: () => Promise<void>;
    isWorking: boolean;
    disconnected: string[];
    addresses: string[];
}

/** A service that exists only here. It uses every part of the contract, and the automations know nothing of it. */
export function courierModule(): { module: IntegrationModule; courier: Courier } {
    const courier: Courier = {
        team: new Set(['ann', 'tom']),
        asked: [],
        replies: [],
        isWorking: true,
        disconnected: [],
        addresses: [],
    };
    const module: IntegrationModule = {
        description: {
            id: 'courier',
            name: 'Courier',
            fields: [
                { id: 'token', label: words('Token'), secret: true },
                { id: 'depot', label: words('Depot'), optional: true },
            ],
            triggers: [
                {
                    id: 'parcel',
                    label: words('A parcel changes'),
                    conditions: [
                        { id: 'label', label: words('Label'), values: 'text' },
                        {
                            id: 'size',
                            label: words('Size'),
                            values: [
                                { id: 's', label: words('Small') },
                                { id: 'l', label: words('Large') },
                            ],
                        },
                    ],
                },
                { id: 'ready', label: words('A parcel is ready'), once: true, conditions: [] },
                {
                    id: 'message',
                    label: words('A message in a room'),
                    conditions: [{ id: 'room', label: words('Room'), values: 'find', required: true }],
                },
            ],
        },
        async connect({ fields, address }) {
            await courier.connect?.();
            if (fields.token === 'wrong') throw new IntegrationError('The token is not valid');
            if (fields.token === 'loud') throw new IntegrationError('The token loud is not valid');
            if (fields.token === 'broken') throw new Error('token=broken at line 3');
            courier.addresses.push(address);
            return {
                name: fields.depot ?? 'North depot',
                values: { token: fields.token!, seal: `seal-${fields.token}` },
            };
        },
        async check() {
            return courier.isWorking ? { ok: true } : { ok: false, message: 'The token was revoked' };
        },
        async disconnect({ values }) {
            if (!courier.isWorking) throw new Error('away');
            courier.disconnected.push(values.token!);
        },
        verify({ headers, body }, { values }) {
            const given = Buffer.from(headers.get('x-courier-seal')!, 'hex');
            return timingSafeEqual(given, createHmac('sha256', values.seal!).update(body).digest());
        },
        read({ headers, body }) {
            const text = Buffer.from(body).toString();
            if (text.startsWith('hello:')) return { kind: 'answer', body: text.slice(6), contentType: 'text/html' };
            const event = JSON.parse(text) as Omit<IntegrationEvent, 'id'>;
            if ((event.on as string) === 'nothing') return { kind: 'ignore' };
            return { kind: 'event', event: { id: headers.get('x-courier-delivery')!, ...event } };
        },
        async find(what, text) {
            return what === 'people' ? [{ id: 'ann', name: `Ann (${text})` }] : [{ id: 'r1', name: 'Loading bay' }];
        },
        async isOnTeam({ id }) {
            courier.asked.push(id);
            return courier.onTeam ? courier.onTeam(id) : courier.team.has(id);
        },
        async reply(text, subject, { values }) {
            courier.replies.push({ text, subject: subject.id, place: subject.place, token: values.token! });
            return (await courier.reply?.()) ?? { url: 'https://courier.test/replies/1' };
        },
    };
    return { module, courier };
}

export const SECRET = 'courier-secret-token';

/** Cloud with the service, one connection of it, and short words for what the service sends. */
export async function withCourier(dialect: Dialect, { callMs = 2000 } = {}) {
    const { module, courier } = courierModule();
    const c = await automationStore(dialect, undefined, { modules: [module], callMs });
    const call = async <T = any>(token: string, method: string, path = '', body?: unknown, headers = {}) => {
        const response = await fetch(
            `http://127.0.0.1:${c.server.port}/v1/organizations/${c.org.id}/integrations${path}`,
            {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                    ...headers,
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            }
        );
        return { status: response.status, body: (await response.json()) as T };
    };
    const connect = async (more: Record<string, unknown> = {}) =>
        c.ok(
            await call<IntegrationConnection>(c.people.alice.token, 'POST', '', {
                service: 'courier',
                fields: { token: SECRET },
                ...more,
            })
        );
    const connection = await connect();
    let count = 0;

    const eventOf = (more: Partial<IntegrationEvent> = {}) => ({
        at: c.clock.now,
        on: 'parcel',
        subject: { id: 'P-1', title: 'Parcel 1', url: 'https://courier.test/parcels/1', place: { depot: 'north' } },
        facts: { label: ['fragile'], size: ['s'] },
        by: { id: 'ann', name: 'Ann' },
        text: 'Please pack it',
        ...more,
    });
    const deliver = async (
        body: string,
        {
            id = connection.id,
            seal = `seal-${SECRET}`,
            delivery = `d-${++count}`,
            headers = {} as Record<string, string>,
        } = {}
    ) => {
        const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/integrations/${id}/events`, {
            method: 'POST',
            headers: {
                'x-courier-seal': createHmac('sha256', seal).update(body).digest('hex'),
                'x-courier-delivery': delivery,
                ...headers,
            },
            body,
        });
        return { status: response.status, text: await response.text(), type: response.headers.get('content-type') };
    };
    /** A genuine event, and all the work after it. */
    const send = async (more: Partial<IntegrationEvent> = {}) => {
        const answer = await deliver(JSON.stringify(eventOf(more)));
        if (answer.status !== 200) throw new Error(`${answer.status} ${answer.text}`);
        await c.settle();
    };
    const automate = async (
        trigger: Partial<AutomationEventTrigger> = {},
        more: Partial<AutomationDocument> = {}
    ): Promise<AutomationDetail> => {
        const made = await c.create({
            name: 'Pack',
            triggers: [{ type: 'event', connection: connection.name, on: 'parcel', ...trigger }],
            ...more,
        });
        return c.enable(made.id);
    };
    const started = async () => (await c.runs('?limit=100')).toReversed();
    return {
        ...c,
        c: c as AutomationStoreFixture,
        courier,
        call,
        connect,
        connection,
        eventOf,
        deliver,
        send,
        automate,
        started,
    };
}
