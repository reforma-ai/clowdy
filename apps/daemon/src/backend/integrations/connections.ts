import { randomUUID } from 'node:crypto';
import {
    type IntegrationContext,
    IntegrationError,
    type IntegrationModule,
    integrationRegistry,
} from '@clowdy/integrations';
import { MAX_INTEGRATION_CONNECTIONS } from '@clowdy/protocol';

import { grow } from '../automations/automations';
import { refusal } from '../automations/refusal';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { BackendSecretBox } from '../secretBox';
import { recordAuditEvent } from '../store/audit';

import type {
    BackendPrincipal,
    IntegrationCheck,
    IntegrationConnection,
    IntegrationDescription,
    IntegrationFound,
    IntegrationsList,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';

export interface ConnectionRow {
    id: string;
    teamId: string;
    service: string;
    name: string;
    account: string;
    address: string;
    /** Encrypted. */
    values: string;
    createdAt: number;
    lastEventAt: number | null;
    /** The account whose events come to the shared address of its service. */
    accountKey: string | null;
}

/** A connection that can be worked with: its module is a part of this Cloud, and its secrets could be read. */
export interface OpenConnection {
    row: ConnectionRow;
    module: IntegrationModule;
    values: Record<string, string>;
}

export interface BackendIntegrationOptions {
    modules?: readonly IntegrationModule[];
    fetch?: typeof fetch;
    now?: () => number;
    /** How long a service may take. */
    callMs?: number;
}

/** Work that reaches a service, for after the transaction of the request. */
export type AfterCommit<T> = () => Promise<T>;
/** The request asked again who it is, since a person can lose the rights while the service answers. */
export type AskAgain = (tx: BackendTransaction) => Promise<BackendPrincipal>;

const CALL_MS = 10_000;
const MAX_NAME = 100;
const MAX_FIELD = 20_000;
const MAX_FOUND = 50;
const MAX_MESSAGE = 300;
const NO_SERVICE = 'This Cloud does not have the service of the connection any more';
const NO_VALUES = 'The keys of this connection cannot be read, so connect the service again';
const NO_ANSWER = 'The service could not be reached';

/** The service may have done what it was asked and only its answer is missing. */
export class IntegrationTimeout extends IntegrationError {
    constructor() {
        super('The service did not answer in time');
    }
}

const invalid = (message: string) => new BackendError('invalid', message);
const keyOf = (name: string) => name.trim().normalize('NFKC').toLowerCase();
/** One line of plain text. Words from outside go through it before anybody reads them. */
export const plain = (text: string, length: number) =>
    text
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
        .trim()
        .slice(0, length);

/**
 * The services of an Organization. Everything given to connect one is encrypted with the key that also keeps the secrets of MCP servers, and leaves only for its module. No
 * answer, error or log of this has any of it: what a module says goes to an administrator only as an `IntegrationError` that holds none of the values.
 */
export class BackendIntegrations {
    readonly modules: ReadonlyMap<string, IntegrationModule>;
    private readonly secrets: BackendSecretBox;
    private readonly fetch: typeof fetch;
    private readonly now: () => number;
    private readonly callMs: number;

    constructor(
        private readonly store: BackendStore,
        { modules = [], fetch: reach = fetch, now = Date.now, callMs = CALL_MS }: BackendIntegrationOptions = {}
    ) {
        this.modules = integrationRegistry(modules);
        this.secrets = new BackendSecretBox(store.directory);
        this.fetch = reach;
        this.now = now;
        this.callMs = callMs;
    }

    readonly describe = (service: string): IntegrationDescription | undefined => this.modules.get(service)?.description;

    /* -------------------------------- Requests ------------------------------ */

    async list(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<IntegrationsList> {
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        await this.store.assertTeam(tx, actor, teamId);
        const rows = await queryAll<ConnectionRow>(
            tx,
            'SELECT * FROM integration_connections WHERE "teamId"=$1 ORDER BY "nameKey"',
            [teamId]
        );
        const isAdmin = await this.isAdmin(tx, actor, teamId);
        return {
            services: [...this.modules.values()].map(({ description }) => description),
            connections: rows.map(row => (isAdmin ? forAdmin(row) : forMember(row))),
        };
    }

    async connect(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        { service, name, fields }: { service: string; name?: string; fields: Record<string, string> },
        origin: string,
        again: AskAgain
    ): Promise<AfterCommit<IntegrationConnection>> {
        await this.requireAdmin(tx, actor, teamId);
        if (await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]))
            throw invalid('A personal organization cannot connect services');
        const module = this.modules.get(service);
        if (!module) throw invalid('This Cloud does not have this service');
        const { connect } = module;
        if (!connect) throw invalid('This service is connected in the browser');
        const given = fieldsOf(module.description, fields);
        const wanted = name === undefined ? undefined : plain(name, MAX_NAME);
        if (wanted === '') throw invalid('The name is empty');
        await this.assertRoom(tx, teamId, wanted);
        const id = `int_${randomUUID()}`;
        const address = `${origin}/v1/integrations/${id}/events`;
        const secret = module.description.fields.flatMap(field =>
            field.secret && given[field.id] ? [given[field.id]!] : []
        );

        return async () => {
            const account = await this.call(context => connect({ fields: given, address }, context)).catch(error => {
                throw refusal('service_refused', this.wordsOf(error, secret));
            });
            // The service has something set up from here on, so whatever fails takes it back.
            try {
                const row: ConnectionRow = {
                    id,
                    teamId,
                    service,
                    name: wanted ?? (plain(account.name, MAX_NAME) || module.description.name),
                    account: plain(account.name, MAX_NAME),
                    address,
                    values: this.secrets.sealJson(account.values, { teamId, serverId: id, field: 'connection' }),
                    createdAt: this.now(),
                    lastEventAt: null,
                    accountKey: null,
                };
                await this.store.db.write(async later => {
                    const asker = await again(later);
                    await this.requireAdmin(later, asker, teamId);
                    await this.assertRoom(later, teamId, row.name);
                    await later.execute(
                        `INSERT INTO integration_connections (id, "teamId", service, name, "nameKey", account, address, "values", "createdAt")
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                        [
                            id,
                            teamId,
                            service,
                            row.name,
                            keyOf(row.name),
                            row.account,
                            address,
                            row.values,
                            row.createdAt,
                        ]
                    );
                    await this.changed(later, teamId);
                    await recordAuditEvent(later, asker, 'integration.connected', teamId, null, {
                        connectionId: id,
                        service,
                        name: row.name,
                    });
                });
                return forAdmin(row);
            } catch (error) {
                await this.tell(module, { id, values: account.values });
                throw error;
            }
        };
    }

    async check(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        id: string
    ): Promise<AfterCommit<IntegrationCheck>> {
        await this.requireAdmin(tx, actor, teamId);
        const row = await this.require(tx, teamId, id);
        return async () => {
            const connection = this.open(row);
            if (typeof connection === 'string') return { ok: false, message: connection };
            const secret = Object.values(connection.values);
            try {
                const answer = await this.call(context => connection.module.check(connectedOf(connection), context));
                return answer.ok
                    ? { ok: true }
                    : { ok: false, message: this.wordsOf(new IntegrationError(answer.message), secret) };
            } catch (error) {
                return { ok: false, message: this.wordsOf(error, secret) };
            }
        };
    }

    async find(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        id: string,
        what: string,
        text: string
    ): Promise<AfterCommit<{ found: IntegrationFound[] }>> {
        await this.requireAdmin(tx, actor, teamId);
        const row = await this.require(tx, teamId, id);
        const [trigger, field] = what.split('.');
        const condition = this.describe(row.service)
            ?.triggers.find(each => each.id === trigger)
            ?.conditions.find(each => each.id === field);
        if (what !== 'people' && condition?.values !== 'find') throw invalid('There is nothing of this kind to find');
        return async () => {
            const connection = this.open(row);
            if (typeof connection === 'string') throw refusal('service_refused', connection);
            const { module } = connection;
            if (!module.find) return { found: [] };
            try {
                const found = await this.call(context => module.find!(what, text, connectedOf(connection), context));
                return {
                    found: found
                        .slice(0, MAX_FOUND)
                        .map(each => ({ id: String(each.id), name: plain(each.name, MAX_MESSAGE) || String(each.id) })),
                };
            } catch (error) {
                throw refusal('service_refused', this.wordsOf(error, Object.values(connection.values)));
            }
        };
    }

    /** Forgets the connection first, so its events stop whatever the service says. */
    async disconnect(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        id: string
    ): Promise<AfterCommit<{ id: string; told: boolean }>> {
        await this.requireAdmin(tx, actor, teamId);
        const row = await this.require(tx, teamId, id);
        const connection = this.open(row);
        await tx.execute('DELETE FROM integration_events WHERE "connectionId"=$1', [id]);
        await tx.execute('DELETE FROM integration_connections WHERE id=$1', [id]);
        await this.changed(tx, teamId);
        await recordAuditEvent(tx, actor, 'integration.disconnected', teamId, null, {
            connectionId: id,
            service: row.service,
            name: row.name,
        });
        return async () => ({
            id,
            told: typeof connection !== 'string' && (await this.tell(connection.module, connectedOf(connection))),
        });
    }

    /* ---------------------------------- Use --------------------------------- */

    /** The connection with its secrets, or why it cannot be used. */
    open(row: ConnectionRow): OpenConnection | string {
        const module = this.modules.get(row.service);
        if (!module) return NO_SERVICE;
        try {
            const aad = { teamId: row.teamId, serverId: row.id, field: 'connection' } as const;
            return { row, module, values: this.secrets.openJson(row.values, aad) };
        } catch {
            return NO_VALUES;
        }
    }

    /** Lets a module reach its service, and not for longer than it may. */
    async call<T>(work: (context: IntegrationContext) => Promise<T>): Promise<T> {
        const ending = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new IntegrationTimeout());
                ending.abort();
            }, this.callMs);
        });
        const working = (async () => work({ fetch: this.fetch, signal: ending.signal }))();
        // One that fails after its time has nobody left to hear of it.
        working.catch(() => undefined);
        try {
            return await Promise.race([working, late]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** What a person may read of a failure. Words with a value of the connection in them are not passed on. */
    wordsOf(error: unknown, values: readonly string[]): string {
        if (!(error instanceof IntegrationError)) {
            console.error('A connected service failed', error instanceof Error ? error.name : 'unknown');
            return NO_ANSWER;
        }
        const words = plain(error.message, MAX_MESSAGE);
        return words === '' || values.some(value => value !== '' && error.message.includes(value)) ? NO_ANSWER : words;
    }

    private async tell(module: IntegrationModule, connection: { id: string; values: Record<string, string> }) {
        if (!module.disconnect) return false;
        try {
            await this.call(context => module.disconnect!(connection, context));
            return true;
        } catch (error) {
            this.wordsOf(error, []);
            return false;
        }
    }

    /* --------------------------------- Access ------------------------------- */

    private async requireAdmin(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        if (actor.kind !== 'client')
            throw new BackendError('forbidden', 'Only a person can manage connected services, in the app');
        if (!(await this.isAdmin(tx, actor, teamId)))
            throw new BackendError(
                'forbidden',
                'Only administrators of the Organization can manage connected services'
            );
    }

    private async isAdmin(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<boolean> {
        try {
            await this.store.assertTeamAdmin(tx, actor, teamId);
            return true;
        } catch (error) {
            if (error instanceof BackendError) return false;
            throw error;
        }
    }

    private async require(tx: BackendTransaction, teamId: string, id: string): Promise<ConnectionRow> {
        const row = await connectionById(tx, id);
        if (row?.teamId !== teamId) throw new BackendError('not_found', 'Connection not found');
        return row;
    }

    private async assertRoom(tx: BackendTransaction, teamId: string, name: string | undefined): Promise<void> {
        const names = await queryAll<{ nameKey: string }>(
            tx,
            'SELECT "nameKey" FROM integration_connections WHERE "teamId"=$1',
            [teamId]
        );
        if (names.length >= MAX_INTEGRATION_CONNECTIONS)
            throw refusal('too_many', `An Organization can connect ${MAX_INTEGRATION_CONNECTIONS} services`);
        if (name !== undefined && names.some(({ nameKey }) => nameKey === keyOf(name)))
            throw refusal('name_taken', `Another connection is called "${name}", so give this one its own name`);
    }

    /** Automations can name a connection, so what they say of themselves changes with it. */
    private async changed(tx: BackendTransaction, teamId: string): Promise<void> {
        for (const { id } of await queryAll<{ id: string }>(
            tx,
            'SELECT DISTINCT s.id FROM spaces s JOIN automations a ON a."spaceId"=s.id WHERE s."teamId"=$1 ORDER BY s.id',
            [teamId]
        ))
            await grow(tx, id, 'automations');
    }
}

export const connectionById = (tx: BackendTransaction, id: string) =>
    queryOne<ConnectionRow>(tx, 'SELECT * FROM integration_connections WHERE id=$1', [id]);

export const connectionOfAccount = (tx: BackendTransaction, service: string, key: string) =>
    queryOne<ConnectionRow>(tx, 'SELECT * FROM integration_connections WHERE service=$1 AND "accountKey"=$2', [
        service,
        key,
    ]);

export const connectedOf = ({ row, values }: OpenConnection) => ({ id: row.id, values });

const forMember = ({ id, service, name, createdAt }: ConnectionRow): IntegrationConnection => ({
    id,
    service,
    name,
    createdAt,
});

const forAdmin = (row: ConnectionRow): IntegrationConnection => ({
    ...forMember(row),
    account: row.account,
    address: row.address,
    ...(row.lastEventAt !== null && { lastEventAt: row.lastEventAt }),
});

/** The fields that the service asks for and no others. Messages name a field and never say what was in it. */
function fieldsOf(description: IntegrationDescription, given: Record<string, string>): Record<string, string> {
    const known = new Map(description.fields.map(field => [field.id, field]));
    if (Object.keys(given).some(id => !known.has(id))) throw invalid('This service does not ask for one of the fields');
    const fields: Record<string, string> = {};
    for (const { id, label, optional } of known.values()) {
        const value = Object.hasOwn(given, id) ? given[id]!.trim() : '';
        if (value.length > MAX_FIELD) throw invalid(`${label.en} is too long`);
        if (value !== '') fields[id] = value;
        else if (!optional) throw invalid(`${label.en} is missing`);
    }
    return fields;
}
