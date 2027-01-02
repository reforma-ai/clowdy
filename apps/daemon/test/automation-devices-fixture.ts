import { automationWorkspacePath } from '@clowdy/protocol';

import { BackendAutomationDevices } from '../src/backend/automationDevices';
import { workerStoreFor } from '../src/backend/client';
import { findOrganizationServiceUserId } from '../src/backend/store/serviceUsers';
import { ScriptEngine, scriptEngines } from './helpers';
import { json, type Mode, type SharedDevice, sharedDevice } from './shared-device-fixture';

import type { AutomationStartInput } from '../src/backend/automationDevices/start';
import type { DaemonOptions } from '../src/daemon';
import type { Script } from './helpers';

const quick: Script = async function* () {
    yield { type: 'done' };
};

/** A shared device whose Space has one repository in Cloud too, with Cloud's own entry to it, and how people open its automation chats. */
export async function automationDevice(script: Script = quick, mode: Mode = 'native', options: DaemonOptions = {}) {
    const engine = new ScriptEngine(script);
    const d = await sharedDevice(mode, { engines: scriptEngines(engine), ...options });
    const { store, server } = d.f;
    const devices: BackendAutomationDevices = server.automationDevices;
    const account = (await store.db.read(tx => findOrganizationServiceUserId(tx, d.org.id)))!;
    const dan = await store.db.write(tx => store.createUser(tx, d.f.admin.principal, 'Dan Outsider'));

    /** A request of a person to the automation chats of a Space, `target` being a route of the daemon. */
    const open = (token: string, target: string, init: RequestInit = {}, spaceId: string = d.space.id) =>
        d.f.call(token, `${automationWorkspacePath(d.f.machine.id, spaceId)}/v1/${target}`, init.method ?? 'GET', init);
    const run = (token: string, body: Record<string, unknown>, spaceId?: string) =>
        open(token, 'commands', json({ requestId: crypto.randomUUID(), ...body }), spaceId);
    const start = (input: Partial<AutomationStartInput> = {}) =>
        devices.start({
            machineId: d.f.machine.id,
            spaceId: d.space.id,
            startId: crypto.randomUUID(),
            prompt: 'Do the work',
            engine: 'fake',
            ...input,
        });

    const worker = workerStoreFor(d.h.config.dataDir);
    const workerToken = worker.membership(d.f.backendId)!.token;

    return { ...d, worker, workerToken, engine, devices, account, dan, open, run, start, machineId: d.f.machine.id };
}

export type AutomationDeviceFixture = Awaited<ReturnType<typeof automationDevice>>;
export type { SharedDevice };
