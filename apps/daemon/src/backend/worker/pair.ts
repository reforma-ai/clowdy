import { hostname } from 'node:os';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { validBackendUrl } from './store';
import { machinePlatform } from './worker';

import type { BackendCredential, BackendId, BackendMachine } from '@clowdy/protocol';
import type { WorkerStore } from './store';

/**
 * Redeems a pairing code a member made on the backend, and keeps the membership. The machine key goes with it, so pairing the
 * same machine again keeps its identity on that backend. `ca` pins a backend's own certificate.
 */
export async function pairWithBackend(
    store: WorkerStore,
    input: { url: string; code: string; name?: string; ca?: string }
): Promise<{ backendId: BackendId; machine: BackendMachine }> {
    const url = input.url.replace(/\/+$/, '');
    if (!validBackendUrl(url)) throw new Error('A backend URL is https, or http on this machine only');
    const platform = machinePlatform();
    if (!platform) throw new Error('This operating system cannot be a Clowdy machine');
    const response = await fetch(`${url}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) },
        body: JSON.stringify({
            code: input.code,
            machineKey: store.machineKey,
            name: input.name ?? hostname(),
            platform,
            arch: process.arch,
        }),
        signal: AbortSignal.timeout(15_000),
        // A redirect would carry the code and the machine key to an address nobody checked.
        redirect: 'manual',
        ...(input.ca && { tls: { ca: input.ca } }),
    });
    const body = (await response.json().catch(() => ({}))) as {
        backendId?: BackendId;
        machine?: BackendMachine;
        credential?: BackendCredential;
        error?: string;
        message?: string;
    };
    if (!response.ok || !body.backendId || !body.machine || !body.credential)
        throw new Error(body.message ?? `The backend refused the pairing (${body.error ?? response.status})`);
    store.saveMembership({
        backendId: body.backendId,
        url,
        machineId: body.machine.id,
        token: body.credential.token,
        ca: input.ca ?? null,
    });
    return { backendId: body.backendId, machine: body.machine };
}
