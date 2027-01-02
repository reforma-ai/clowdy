import {
    builtinRoles,
    MAX_ORGANIZATION_ROLES,
    MAX_ORGANIZATION_ROLES_BYTES,
    organizationRolesSchema,
    withMissingRoles,
} from '@clowdy/protocol';
import { z } from 'zod';

import { databaseNumber, queryOne } from './database';
import { BackendError } from './errors';
import { findActiveMachine } from './machines/access';
import { recordAuditEvent } from './store/audit';
import { assertOrganizationVisible } from './store/organizations';

import type {
    BackendPrincipal,
    DelegationRoleProfile,
    OrganizationRoles,
    OrganizationRolesStale,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';

const SCOPE = 'organization-roles';

export const saveRolesSchema = z.strictObject({
    roles: organizationRolesSchema,
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export const importRolesSchema = z.strictObject({ roles: organizationRolesSchema });

interface Saved {
    roles: DelegationRoleProfile[];
    /** The devices whose roles were moved here. */
    devices: string[];
}

async function saved(tx: BackendTransaction, teamId: string): Promise<(Saved & { revision: number }) | undefined> {
    const row = await queryOne<{ value: string; revision: number | bigint }>(
        tx,
        'SELECT value, revision FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
        [SCOPE, teamId]
    );
    return row ? { ...(JSON.parse(row.value) as Saved), revision: databaseNumber(row.revision) } : undefined;
}

async function save(tx: BackendTransaction, teamId: string, { roles, devices }: Saved, revision: number) {
    const value = JSON.stringify({ roles, devices } satisfies Saved);
    if (roles.length > MAX_ORGANIZATION_ROLES || Buffer.byteLength(value) > MAX_ORGANIZATION_ROLES_BYTES)
        throw new BackendError('invalid', 'There is no room for more roles in this Organization');
    await tx.execute(
        `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,$4)
         ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=excluded.revision`,
        [SCOPE, teamId, value, revision]
    );
}

/** The roles of an Organization, for a caller whose access to it was checked. */
export async function rolesOfOrganization(tx: BackendTransaction, teamId: string): Promise<OrganizationRoles> {
    const list = await saved(tx, teamId);
    const personal = await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]);
    return {
        teamId,
        roles: list?.roles ?? builtinRoles(),
        revision: list?.revision ?? 0,
        ...(personal && { personal: true }),
    };
}

/** Tasks keep the last name of a role. Clients read who can be assigned, and the automations that name a role, again when their revision in a Space moves. */
async function followOnTasks(
    tx: BackendTransaction,
    teamId: string,
    before: readonly DelegationRoleProfile[],
    after: readonly DelegationRoleProfile[]
): Promise<void> {
    const names = new Map(before.map(({ id, label }) => [id, label]));
    for (const { id, label } of after)
        if (names.get(id) !== label)
            await tx.execute(
                `UPDATE task_assignees SET name=$1 WHERE kind='role' AND "assigneeId"=$2
                 AND "taskId" IN (SELECT t.id FROM tasks t JOIN spaces s ON s.id=t."spaceId" WHERE s."teamId"=$3)`,
                [label, id, teamId]
            );
    await tx.execute(
        'UPDATE task_spaces SET revision=revision+1 WHERE "spaceId" IN (SELECT id FROM spaces WHERE "teamId"=$1)',
        [teamId]
    );
    await tx.execute(
        'UPDATE automation_spaces SET automations=automations+1 WHERE "spaceId" IN (SELECT id FROM spaces WHERE "teamId"=$1)',
        [teamId]
    );
}

async function seenBy(tx: BackendTransaction, store: BackendStore, actor: BackendPrincipal, teamId: string) {
    const canEdit =
        actor.kind === 'admin' || (actor.kind === 'client' && (await store.access.isAdmin(tx, teamId, actor.userId)));
    return { ...(await rolesOfOrganization(tx, teamId)), canEdit };
}

export async function readOrganizationRoles(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    teamId: string
): Promise<OrganizationRoles> {
    await assertOrganizationVisible(tx, store.access, store.backendId, actor, teamId);
    return seenBy(tx, store, actor, teamId);
}

/** Replaces the list. One made from an older revision is refused with the list as it is now. */
export async function saveOrganizationRoles(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    teamId: string,
    { roles, revision }: z.infer<typeof saveRolesSchema>
): Promise<OrganizationRoles> {
    await assertOrganizationVisible(tx, store.access, store.backendId, actor, teamId);
    await store.assertTeamAdmin(tx, actor, teamId);
    const current = await saved(tx, teamId);
    if (revision !== (current?.revision ?? 0))
        throw new BackendError('conflict', 'The roles were changed by someone else', undefined, {
            reason: 'stale',
            current: await seenBy(tx, store, actor, teamId),
        } satisfies OrganizationRolesStale);
    await save(tx, teamId, { roles, devices: current?.devices ?? [] }, revision + 1);
    await followOnTasks(tx, teamId, current?.roles ?? builtinRoles(), roles);
    await recordAuditEvent(tx, actor, 'organization.roles-changed', teamId, null, { revision: revision + 1 });
    return seenBy(tx, store, actor, teamId);
}

/**
 * Moves the roles of a device to the Personal organization of its owner. The first device fills an empty one, a later one adds what is missing and the built-in roles that only it changed. That a device was
 * moved is written with the roles, so a repeated request changes nothing and a role removed since does not return.
 */
export async function importDeviceRoles(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    { roles }: z.infer<typeof importRolesSchema>
): Promise<{ moved: boolean }> {
    const machine =
        actor.backendId === store.backendId &&
        actor.kind === 'worker' &&
        (await findActiveMachine(tx, actor.machineId));
    if (!machine || !(await store.isActiveUser(tx, machine.ownerUserId))) throw new BackendError('forbidden');
    const personal = await queryOne<{ teamId: string }>(
        tx,
        'SELECT "teamId" FROM personal_organizations WHERE "userId"=$1',
        [machine.ownerUserId]
    );
    if (!personal) throw new BackendError('not_found');
    const current = await saved(tx, personal.teamId);
    if (current?.devices.includes(machine.id)) return { moved: false };
    const next = current ? withMissingRoles(current.roles, roles) : roles;
    const isSame = current !== undefined && JSON.stringify(next) === JSON.stringify(current.roles);
    await save(
        tx,
        personal.teamId,
        { roles: next, devices: [...(current?.devices ?? []), machine.id] },
        // A list that did not change is no reason to refuse what an administrator is editing.
        (current?.revision ?? 0) + (isSame ? 0 : 1)
    );
    if (!isSame) await followOnTasks(tx, personal.teamId, current?.roles ?? builtinRoles(), next);
    return { moved: true };
}
