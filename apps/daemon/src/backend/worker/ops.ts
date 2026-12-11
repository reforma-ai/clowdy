import { BACKEND_MACHINE_OPS } from '@clowdy/protocol';

import type { BackendMachineOp, BackendRequestEnvelope } from '@clowdy/protocol';

/** What an operation knows of its request. An operation that uses personal credentials or files checks `actor.owner`. */
export interface WorkerOpContext {
    /** Backend machine request identity, supplied by the authenticated envelope dispatcher. */
    requestId?: string;
    actor: BackendRequestEnvelope['actor'];
    scope: BackendRequestEnvelope['scope'];
}
export type WorkerOp = (payload: unknown, context: WorkerOpContext) => unknown | Promise<unknown>;
export type WorkerOps = Partial<Record<BackendMachineOp, WorkerOp>>;

/** The operations this worker executes. Later stages add theirs; nothing outside `BACKEND_MACHINE_OPS` can be registered. */
export const defaultWorkerOps: WorkerOps = {
    'machine.ping': (_payload, { actor }) => ({ pong: true, at: Date.now(), userId: actor.userId }),
};

/** Refuses what the protocol does not list and an owner operation for anyone else, whatever the backend sent. */
export function refusal(envelope: BackendRequestEnvelope, ops: WorkerOps): string | null {
    if (!Object.hasOwn(BACKEND_MACHINE_OPS, envelope.op) || !ops[envelope.op])
        return 'The machine does not support this operation';
    if (BACKEND_MACHINE_OPS[envelope.op].access === 'owner' && !envelope.actor.owner)
        return "Only the machine's owner may run this operation";
    return null;
}
