import { clientIdentity, clientTrustEpoch } from '../clientTrust';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { findActiveMachine } from '../machines/access';
import { findOrganizationServiceUserId } from '../store/serviceUsers';

import type { AutomationCaller, AutomationCheck, BackendSpace } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachineRow } from '../machines/access';
import type { BackendStore } from '../store';

/** Who a run acts as on a device of a Space. */
export interface AutomationActor {
    userId: string;
    teamId: string;
    machineId: string;
    /** The owner of the device. */
    ownerUserId: string;
    /** `account`: the Automations account of the Organization. `member`: the only member of a Personal organization, on a device of their own. */
    kind: 'account' | 'member';
}

/** The account an Organization's automations act as, or the only member of a Personal organization. */
async function automationUser(
    tx: BackendTransaction,
    teamId: string
): Promise<Pick<AutomationActor, 'userId' | 'kind'> | null> {
    const personal = await queryOne<{ userId: string }>(
        tx,
        'SELECT "userId" FROM personal_organizations WHERE "teamId"=$1',
        [teamId]
    );
    if (personal) return { userId: personal.userId, kind: 'member' };
    const account = await findOrganizationServiceUserId(tx, teamId);
    return account ? { userId: account, kind: 'account' } : null;
}

/** Whether the device belongs to the Organization and its automations may use it now. */
export async function deviceOpenness(
    tx: BackendTransaction,
    store: BackendStore,
    teamId: string,
    machine: MachineRow
): Promise<{ check: AutomationCheck; user: Pick<AutomationActor, 'userId' | 'kind'> | null }> {
    const user = await automationUser(tx, teamId);
    const no = (reason: 'not_in_organization' | 'not_open') => ({
        check: { answer: 'no', reason, fixedBy: 'admin' } as const,
        user: null,
    });
    // A device acts for its owner: a disabled owner's device serves nobody.
    if (!user || !(await store.isActiveUser(tx, machine.ownerUserId))) return no('not_in_organization');
    if (user.kind === 'member') {
        const own = machine.ownerUserId === user.userId && (await store.access.isMember(tx, teamId, user.userId));
        if (!own) return no('not_in_organization');
    } else {
        const shared = await queryOne(
            tx,
            `SELECT 1 FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"='machine' AND "resourceId"=$2`,
            [teamId, machine.id]
        );
        if (!shared) return no('not_in_organization');
        const open = await store.resourceAccess.canUseResource(
            tx,
            teamId,
            'machine',
            machine.id,
            user.userId,
            machine.ownerUserId
        );
        if (!open) return no('not_open');
    }
    return { check: { answer: 'yes', reason: 'ready', fixedBy: 'nobody' }, user };
}

/**
 * Says who a run acts as on a device of a Space, and refuses when it may not run there. It is the one decision behind every start, every
 * check of a device and every opened chat, and it is made again each time: nothing keeps its answer.
 */
export async function automationActor(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    spaceId: string
): Promise<AutomationActor> {
    const space = await queryOne<Pick<BackendSpace, 'teamId'>>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [
        spaceId,
    ]);
    if (!space) throw new BackendError('not_found', 'Machine not found');
    const actor = await organizationActor(tx, store, machineId, space.teamId);
    if (!(await store.access.canUseSpace(tx, spaceId, actor.userId)))
        throw new BackendError('forbidden', 'Automations have no access to this Space');
    await store.spaceFor(tx, { backendId: store.backendId, kind: 'worker', machineId }, spaceId);
    return actor;
}

async function organizationActor(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    teamId: string
): Promise<AutomationActor> {
    const machine = await findActiveMachine(tx, machineId);
    if (!machine) throw new BackendError('not_found', 'Machine not found');
    const { user } = await deviceOpenness(tx, store, teamId, machine);
    if (!user) throw new BackendError('not_found', 'Machine not found');
    if (!machine.controllerRequired) throw new BackendError('forbidden', 'Remote access is disabled on this machine');
    return { ...user, teamId, machineId, ownerUserId: machine.ownerUserId };
}

/**
 * A connection that acts as the Automations account inside one Space. With a `token` a person with access to the Space opened it, and
 * without one it is Cloud itself. It is an object of this process and never leaves it, so there is no secret to take.
 * With a `teamId` instead of a Space it reaches no Space at all: Cloud can only ask the device whether it is ready.
 */
export type AutomationConnection =
    | { readonly spaceId: string; readonly token?: string; readonly stop?: undefined }
    | { readonly teamId: string; readonly spaceId?: undefined; readonly token?: undefined; readonly stop?: undefined }
    /** Cloud takes back runs it sent to this device. It needs no access of the Organization, which may be what was lost, and can do nothing else. */
    | { readonly stop: true; readonly spaceId?: undefined; readonly token?: undefined };

export interface AutomationAuthorization {
    actor: AutomationActor;
    caller: AutomationCaller;
    /** Whose requests these count as. */
    countedAs: string;
    /** Changes with everything the decision was made from, so a change of it ends an open stream, also one that leaves the access in place. */
    epochs: string;
}

async function membershipState(tx: BackendTransaction, store: BackendStore, teamId: string, userId: string) {
    return [
        await store.access.membership(tx, teamId, userId),
        [...(await store.access.spaceIdsIn(tx, teamId, userId))].sort(),
    ];
}

/** The decision for one connection. It throws when the person, the account, the device or the Space lost what it needs. */
export async function authorizeAutomationConnection(
    tx: BackendTransaction,
    store: BackendStore,
    connection: AutomationConnection,
    machineId: string
): Promise<AutomationAuthorization> {
    if (connection.stop) return stopAuthorization(tx, machineId);
    let person: { userId: string; trust: number; identity: string } | undefined;
    if (connection.token !== undefined) {
        const principal = await store.authenticate(tx, connection.token);
        if (principal.kind !== 'client' || principal.backendId !== store.backendId) throw new BackendError('forbidden');
        // Before anything of the device is said: an outsider learns only that there is nothing here.
        if (!(await store.access.canUseSpace(tx, connection.spaceId, principal.userId)))
            throw new BackendError('not_found', 'Machine not found');
        const credentialId = await store.credentialId(tx, connection.token);
        const trust = await clientTrustEpoch(tx, principal.userId, credentialId);
        person = {
            userId: principal.userId,
            trust,
            identity: await clientIdentity(tx, principal.userId, credentialId),
        };
    }
    const actor =
        connection.spaceId === undefined
            ? await organizationActor(tx, store, machineId, connection.teamId)
            : await automationActor(tx, store, machineId, connection.spaceId);
    if (person) {
        // In a Personal organization the chats are the member's own, and ordinary access opens them.
        if (actor.kind !== 'account') throw new BackendError('not_found', 'Machine not found');
        if (person.trust < 0)
            throw new BackendError('forbidden', 'Approve this device with a pairing code to control this machine');
    }
    const owner = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [actor.ownerUserId]);
    const epochs = JSON.stringify(
        [
            actor,
            owner,
            await store.resourceAccess.resourceEpochsFor(tx, 'machine', machineId),
            await membershipState(tx, store, actor.teamId, actor.userId),
            person && [person, await membershipState(tx, store, actor.teamId, person.userId)],
        ],
        (_, value) => (typeof value === 'bigint' ? value.toString() : value)
    );
    return {
        actor,
        caller: person ? 'member' : 'cloud',
        // What Cloud asks by itself takes nothing from anybody's own requests.
        countedAs: person?.userId ?? `cloud:${machineId}`,
        epochs,
    };
}

/** A device that is enrolled can always be told to stop a run. It looks for the run among those Cloud sent it, and for nothing else. */
async function stopAuthorization(tx: BackendTransaction, machineId: string): Promise<AutomationAuthorization> {
    const machine = await findActiveMachine(tx, machineId);
    if (!machine) throw new BackendError('not_found', 'Machine not found');
    const { ownerUserId } = machine;
    return {
        actor: { userId: ownerUserId, teamId: '', machineId, ownerUserId, kind: 'member' },
        caller: 'cloud',
        countedAs: `cloud:${machineId}`,
        epochs: JSON.stringify(['stop', machineId, ownerUserId]),
    };
}
