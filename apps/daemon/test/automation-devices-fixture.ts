import { BackendAutomationDevices } from '../src/backend/automationDevices';
import { workerStoreFor } from '../src/backend/client';
import { findOrganizationServiceUserId } from '../src/backend/store/serviceUsers';
import { ScriptEngine, scriptEngines } from './helpers';
import { json, type Mode, type SharedDevice, sharedDevice } from './shared-device-fixture';

import type { AutomationStartInput } from '../src/backend/automationDevices/start';
import type { TunnelPeer } from '../src/backend/workspace/authorization';
import type { TunnelRequestProxy } from '../src/backend/workspace/requestProxy';
import type { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import type { DaemonOptions } from '../src/daemon';
import type { Script } from './helpers';

/** What a test reaches inside the tunnel. */
interface TunnelParts {
    timer: ReturnType<typeof setInterval>;
    peers: Map<string, TunnelPeer>;
    send: (peer: TunnelPeer, message: Record<string, unknown>) => boolean;
    requestProxy: Pick<TunnelRequestProxy, 'getLiveRequestAuthority' | 'sweep'> & { requests: Map<string, unknown> };
}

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
        d.f.call(
            token,
            `/v1/machines/${d.f.machine.id}/spaces/${spaceId}/automations/daemon/v1/${target}`,
            init.method ?? 'GET',
            init
        );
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

    /** The tunnel of the backend with its parts, to change what travels through it or to ask it past the routes. */
    const { tunnel } = (devices as unknown as { services: { tunnel: BackendDaemonTunnel } }).services;
    const wires = tunnel as unknown as TunnelParts;

    return {
        ...d,
        tunnel,
        wires,
        worker,
        workerToken,
        engine,
        devices,
        account,
        dan,
        open,
        run,
        start,
        machineId: d.f.machine.id,
    };
}

export type AutomationDeviceFixture = Awaited<ReturnType<typeof automationDevice>>;

/** The repository of the shared project as a folder of the Space in Cloud. `at`: its address there. `here`: the device has the clone. */
export async function repository(d: AutomationDeviceFixture, at = 'https://github.com/acme/app.git', here = true) {
    const response = await d.f.call(d.f.client.token, `/v1/spaces/${d.space.id}/folders`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'app', gitUrl: 'https://github.com/acme/app.git' }),
    });
    if (!response.ok) throw new Error(`No folder: ${response.status}`);
    const folder = (await response.json()) as { id: string };
    await d.f.store.db.write(tx => tx.execute('UPDATE space_folders SET "gitUrl"=$1 WHERE id=$2', [at, folder.id]));
    if (here) linkFolder(d, folder.id);
    return folder.id;
}

export function linkFolder(d: AutomationDeviceFixture, folderId: string) {
    d.worker.mapFolder(d.f.backendId, d.space.id, folderId, d.path);
}

export type { SharedDevice };
