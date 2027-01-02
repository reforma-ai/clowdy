import {
    builtinRoles,
    type DelegationRoleProfile,
    mergeContext,
    mergeContextPolicy,
    mergeToolDeny,
    narrowedRole,
    wholeRoles,
} from '@clowdy/protocol';

import { cachedOrganizationRoles } from '../backend/worker/settings';
import { type DelegationSnapshot, readDelegation } from '../db/appSettings';

import type { Database } from 'bun:sqlite';

export interface RoleSource {
    store: { db: Database };
    config: { dataDir: string };
}

/**
 * The roles of the chats of a project: those of the Organization its Space belongs to, as this device received them last, else the device's own (no account, a Space that
 * is only here, or a list that never came). A role of the Organization keeps what this device denies or leaves out of the role with the same ID.
 */
export function projectRoles({ store, config }: RoleSource, projectId: string): DelegationRoleProfile[] {
    const own = wholeRoles(readDelegation(store.db));
    return (
        cachedOrganizationRoles(config.dataDir, projectId)?.map(role =>
            narrowedRole(
                role,
                own.find(({ id }) => id === role.id)
            )
        ) ?? own
    );
}

/** The role catalog shown to agents: names and descriptions only. Unreadable settings leave the built-in roles, so a bad row never stops a run. */
export function roleCatalog(source: RoleSource, projectId: string) {
    let roles: DelegationRoleProfile[];
    try {
        roles = projectRoles(source, projectId);
    } catch {
        roles = builtinRoles();
    }
    return roles.map(({ id, label, description }) => ({ id, label, description }));
}

/** What a chat keeps of its role from its start. Absent for a role that changes nothing. */
export function roleSnapshot(role: DelegationRoleProfile): DelegationSnapshot | undefined {
    const deny = mergeToolDeny(role.deny);
    const context = mergeContext(role.context);
    const contextPolicy = mergeContextPolicy(role.contextPolicy);
    if (!role.instructions && !deny && !context && !contextPolicy) return undefined;
    return {
        id: role.id,
        ...(role.instructions && { instructions: role.instructions }),
        ...(deny && { deny }),
        ...(context && { context }),
        ...(contextPolicy && { contextPolicy }),
    };
}
