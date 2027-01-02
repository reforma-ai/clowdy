import { hostname } from 'node:os';
import { BACKEND_PROTOCOL_VERSION, messageDescriptorSchema } from '@clowdy/protocol';

import { BackendError } from '../errors';
import { validBackendUrl } from './store';
import { machinePlatform } from './worker';

import type { BackendCredential, BackendId, BackendMachine } from '@clowdy/protocol';
import type { WorkerStore } from './store';

const MAX_PAIR_ANSWER_BYTES = 64 * 1024;

/** The answer's JSON, read up to a cap; an answer that is larger, or not JSON, is `{}` so the caller reports a refusal. */
export async function readCapped(response: Response): Promise<unknown> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_PAIR_ANSWER_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        return {};
    }
    const reader = response.body?.getReader();
    if (!reader) return {};
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done || !value) break;
        size += value.byteLength;
        if (size > MAX_PAIR_ANSWER_BYTES) {
            await reader.cancel().catch(() => undefined);
            return {};
        }
        chunks.push(value);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        return {};
    }
}

/**
 * Redeems a pairing code a member made on the backend, and keeps the membership. The machine key goes with it, so pairing the
 * same machine again keeps its identity on that backend. `ca` pins a backend's own certificate.
 */
export async function pairWithBackend(
    store: WorkerStore,
    input: { url: string; code: string; name?: string; ca?: string; remoteAccess?: boolean; fetch?: typeof fetch }
): Promise<{ backendId: BackendId; machine: BackendMachine }> {
    const url = input.url.replace(/\/+$/, '');
    if (!validBackendUrl(url)) throw new Error('A backend URL is https, or http on this machine only');
    const platform = machinePlatform();
    if (!platform) throw new Error('This operating system cannot be a Clowdy machine');
    const callFetch = input.fetch ?? fetch;
    const response = await callFetch(`${url}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) },
        body: JSON.stringify({
            code: input.code,
            machineKey: store.machineKey,
            name: input.name ?? hostname(),
            platform,
            arch: process.arch,
            ...(input.remoteAccess === true && { remoteAccess: true }),
        }),
        signal: AbortSignal.timeout(15_000),
        // A redirect would carry the code and the machine key to an address nobody checked.
        redirect: 'manual',
        ...(input.ca && { tls: { ca: input.ca } }),
    });
    const body = ((await readCapped(response)) ?? {}) as {
        backendId?: BackendId;
        machine?: BackendMachine;
        credential?: BackendCredential;
        error?: string;
        message?: string;
        messageDescriptor?: unknown;
    };
    if (!response.ok || !body.backendId || !body.machine || !body.credential)
        throw new BackendError(
            'invalid',
            body.message ?? `The backend refused the pairing (${body.error ?? response.status})`,
            messageDescriptorSchema.safeParse(body.messageDescriptor).data
        );
    store.saveMembership({
        backendId: body.backendId,
        url,
        machineId: body.machine.id,
        machineName: body.machine.name,
        token: body.credential.token,
        ca: input.ca ?? null,
    });
    return { backendId: body.backendId, machine: body.machine };
}
