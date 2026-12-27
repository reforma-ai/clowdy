import { authenticatedWorkerAuthority } from '../actor';

import type { ActorContext, CloudExecutionGrant } from '../actor';
import type { HostedExecutions } from './hostedExecution';
import type { HostedPresentationAuthority, HostedTargetsOptions } from './hostedTargets';

/** No captured actor can mint here: execution presentation retains its eagerly initiated grant. */
export function createHostedTargetAuthority(
    executions: Pick<HostedExecutions, 'retainPresentation'>
): HostedTargetsOptions['authority'] {
    const identity = (actor: ActorContext, projectId: string) => {
        const proof = authenticatedWorkerAuthority(actor);
        if (!proof?.clientId) throw new Error('Hosted client authority is unavailable');
        proof.assertCurrent(projectId);
        return JSON.stringify([
            proof.clientId,
            JSON.stringify([projectId, proof.clientId]),
            proof.backendId,
            proof.userId,
            proof.machineId,
            proof.enrollmentId,
        ]);
    };
    const wrap = (grant: CloudExecutionGrant, release: () => void): HostedPresentationAuthority => ({
        originClientId: grant.clientId,
        authorityId: JSON.stringify([grant.projectId, grant.clientId]),
        backendId: grant.backendId,
        userId: grant.userId,
        machineId: grant.machineId,
        enrollmentId: grant.enrollmentId,
        lifetime: grant.signal,
        assertCurrent: () => grant.assertCurrent(),
        check: signal => grant.verify(signal),
        release,
    });
    return {
        actorIdentity: identity,
        async forActor(actor, projectId, signal) {
            identity(actor, projectId);
            const proof = authenticatedWorkerAuthority(actor)!;
            if (!proof.acquireExecutionGrant) throw new Error('Hosted grant is unavailable');
            const grant = await proof.acquireExecutionGrant(projectId, { signal });
            return wrap(grant, () => grant.release());
        },
        async forExecution(execution, signal) {
            const retained = await executions.retainPresentation(execution, signal);
            return wrap(retained.grant, retained.release);
        },
    };
}
