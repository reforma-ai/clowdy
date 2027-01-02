import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { cleanup } from './backend-workspace-fixture';

import type {
    AutomationDetail,
    AutomationDocument,
    AutomationRunListItem,
    AutomationRunReport,
} from '@clowdy/protocol';
import type { BackendAutomationRuns } from '../src/backend/automations/runs';
import type { PushProviders } from '../src/backend/push/config';
import type { BackendServeOptions } from '../src/backend/server';

// PostgreSQL runs too when CLOWDY_TEST_POSTGRES_URL names a disposable local server; each case gets a scratch database.
const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Automation tests on PostgreSQL require a disposable local database');
export type Dialect = 'sqlite' | 'postgres';
export const DIALECTS: Dialect[] = postgresUrl ? ['sqlite', 'postgres'] : ['sqlite'];
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The address of a new database on that server. */
export async function scratch(): Promise<string> {
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_automations_${crypto.randomUUID().replaceAll('-', '')}`;
    await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
    cleanup.push(async () => {
        await administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
        await administrator.close();
    });
    const destination = new URL(postgresUrl!);
    destination.pathname = name;
    const migration = new SQL({ url: destination.href, bigint: true, max: 1 });
    await migratePostgres(migration);
    await migration.close();
    return destination.href;
}

export interface Answer<T = any> {
    status: number;
    body: T;
}

/**
 * Cloud with an Organization, its people and two devices that are known and never connect, on a clock the test moves. Nothing reaches a device here, so what is tested
 * is what Cloud keeps and decides. `settle` lets the loop look at everything once.
 */
export async function automationStore(
    dialect: Dialect,
    push?: PushProviders,
    integrations?: BackendServeOptions['integrations'],
    more: Pick<BackendServeOptions, 'web'> = {}
) {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-automations-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const url = dialect === 'postgres' ? await scratch() : undefined;
    const open = () =>
        url ? BackendStore.open(new PostgresBackendDatabase(url), { directory }) : BackendStore.openSqlite(directory);
    const clock = { now: Date.UTC(2027, 0, 4, 10, 0, 0) };
    const serve = (store: BackendStore) =>
        startBackend(store, {
            automations: { now: () => clock.now },
            ...(push && { push }),
            ...(integrations && { integrations }),
            ...more,
        });
    let store = await open();
    let server = serve(store);
    cleanup.push(
        () => store.close(),
        () => server.stop(true)
    );

    const made = await store.db.write(async tx => {
        const { admin, client: alice, user } = (await store.bootstrap(tx))!;
        const [bob, carol, dan] = [
            await store.createUser(tx, admin.principal, 'Bob Member'),
            await store.createUser(tx, admin.principal, 'Carol Outsider'),
            await store.createUser(tx, admin.principal, 'Dan Admin'),
        ];
        const org = await store.createTeam(tx, admin.principal, 'Shared', user.id);
        await store.setMembership(tx, admin.principal, org.id, bob.user.id, 'member');
        await store.setMembership(tx, admin.principal, org.id, dan.user.id, 'admin');
        const space = await store.createSpace(tx, alice.principal, org.id, 'Shared');
        const other = await store.createSpace(tx, alice.principal, org.id, 'Other');
        return { admin, alice, user, bob, carol, dan, org, space, other };
    });
    const machines = new BackendMachines(store);
    const device = async (owner: typeof made.alice.principal, name: string) => {
        const { code } = await store.db.write(tx => machines.createPairing(tx, owner));
        const paired = await store.db.write(tx =>
            machines.pair(tx, { code, machineKey: crypto.randomUUID(), name, platform: 'linux', arch: 'x64' })
        );
        return { id: paired.machine.id, token: paired.credential.token };
    };
    const laptop = await device(made.alice.principal, 'Laptop');
    const bobs = await device(made.bob.credential.principal as typeof made.alice.principal, 'Bob host');
    await store.db.write(tx =>
        store.resourceAccess.setAccess(tx, made.alice.principal, made.org.id, 'machine', laptop.id, { mode: 'all' })
    );

    const request = async <T = any>(
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ): Promise<Answer<T>> => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/spaces/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                ...headers,
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as T };
    };
    /** Requests about the shared Space. */
    const ask = <T = any>(token: string, method: string, path: string, body?: unknown, headers = {}) =>
        request<T>(token, method, `${made.space.id}/${path}`, body, headers);
    const as =
        (token: string, headers = {}) =>
        <T = any>(method: string, path: string, body?: unknown) =>
            ask<T>(token, method, path, body, headers);

    const ok = <T>({ status, body }: Answer<T>): T => {
        if (status !== 200) throw new Error(`${status} ${JSON.stringify(body)}`);
        return body;
    };
    const alice = as(made.alice.token);
    const document = (more: Partial<AutomationDocument> = {}): AutomationDocument => ({
        name: 'Upkeep',
        triggers: [{ type: 'manual' }],
        where: { device: 'Laptop' },
        flow: [{ script: 'work', run: 'echo done' }],
        ...more,
    });
    const create = async (more: Partial<AutomationDocument> = {}) =>
        ok(await alice<AutomationDetail>('POST', 'automations', { document: document(more) }));
    const enable = async (id: string, enabled = true) =>
        ok(await alice<AutomationDetail>('PUT', `automations/${id}/enabled`, { enabled }));
    const get = async (id: string) => ok(await alice<AutomationDetail>('GET', `automations/${id}`));
    const runs = async (query = '') =>
        ok(await alice<{ runs: AutomationRunListItem[] }>('GET', `automation-runs${query}`)).runs;
    const startRun = async (id: string) => ok(await alice<AutomationRunListItem>('POST', `automations/${id}/runs`, {}));

    const parts = () =>
        server.automationRunner as unknown as {
            services: { runs: BackendAutomationRuns };
            tick: () => Promise<number>;
            running?: Promise<void>;
            work: Set<Promise<unknown>>;
            busy: Set<string>;
        };
    const settle = async () => {
        server.automationRunner.wake();
        for (let i = 0; i < 500; i++) {
            const { running, work } = parts();
            if (!running && work.size === 0) return;
            await Promise.allSettled([running, ...work]);
        }
        throw new Error('The loop does not come to rest');
    };
    const sleepTo = async (time: number) => {
        clock.now = time;
        await settle();
    };
    const pass = (ms: number) => sleepTo(clock.now + ms);

    /** Writes down that the device took the run, as a start does. */
    const take = (id: string) =>
        store.db.write(tx =>
            tx.execute(
                `UPDATE automation_runs SET state='preparing', "sentAt"=$2, "takenAt"=$2, "nextTryAt"=NULL, "waitReason"=NULL, "startUntil"=NULL WHERE id=$1`,
                [id, clock.now]
            )
        );
    const report = (id: string, more: Partial<AutomationRunReport> = {}, machineId = laptop.id) =>
        store.db.write(tx =>
            parts().services.runs.report(tx, machineId, {
                runId: id,
                seq: 1,
                state: 'running',
                projectId: 'prj_1',
                steps: [{ stepId: 'work', kind: 'script', state: 'running', attempts: 1 }],
                pullRequests: [],
                workMs: 0,
                ...more,
            })
        );

    return {
        ...made,
        directory,
        get store() {
            return store;
        },
        get server() {
            return server;
        },
        /** Cloud stops and comes back on the same data. */
        restart: async () => {
            await server.stop(true);
            await store.close();
            store = await open();
            server = serve(store);
        },
        clock,
        laptop,
        bobs,
        request,
        ask,
        as,
        alice,
        bob: as(made.bob.credential.token),
        carol: as(made.carol.credential.token),
        dan: as(made.dan.credential.token),
        /** An agent in a chat of Alice on her own device. */
        agent: as(laptop.token, { 'x-clowdy-chat': 'cht_agent' }),
        ok,
        document,
        create,
        enable,
        get,
        runs,
        startRun,
        settle,
        sleepTo,
        pass,
        take,
        report,
        cloud: parts,
        rows: <T = any>(query: string, values: (string | number)[] = []) =>
            store.db.read(tx => tx.all<T & Record<string, unknown>>(query, values)) as Promise<T[]>,
        people: made,
    };
}
export type AutomationStoreFixture = Awaited<ReturnType<typeof automationStore>>;
