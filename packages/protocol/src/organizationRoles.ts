import { z } from 'zod';

import {
    type DelegationRoleProfile,
    type DelegationSettings,
    delegationProfiles,
    delegationRoleProfileSchema,
    mergeContext,
    mergeContextPolicy,
    mergeToolDeny,
} from './commands';

/** What the saved list of an Organization may weigh as JSON. A device reads it with every turn. */
export const MAX_ORGANIZATION_ROLES_BYTES = 1024 * 1024;
export const MAX_ORGANIZATION_ROLES = 100;

/** The AI roles of an Organization: whole roles, the built-in ones included. Default is always among them. */
export const organizationRolesSchema = z
    .array(delegationRoleProfileSchema)
    .max(MAX_ORGANIZATION_ROLES)
    .refine(roles => new Set(roles.map(({ id }) => id)).size === roles.length, 'Role IDs must be unique')
    .refine(roles => roles.some(({ id }) => id === 'default'), 'The Default role stays')
    .refine(
        roles => !roles.some(role => role.id === 'default' && role.assignable),
        'Tasks are not assigned to Default'
    );

export interface OrganizationRoles {
    teamId: string;
    roles: DelegationRoleProfile[];
    /** Zero while nobody saved a list: the roles are then the built-in ones. */
    revision: number;
    /** The Personal organization of one person. At revision zero the roles of their devices were not moved to it yet. */
    personal?: boolean;
    /** The caller may save the list. */
    canEdit?: boolean;
}

/** What a refused save says beside its message: the list as it is now. */
export interface OrganizationRolesStale {
    reason: 'stale';
    current: OrganizationRoles;
}

export interface OrganizationRolesRoutes {
    'GET /v1/organizations/:team/roles': { response: OrganizationRoles };
    /** Administrators only. `revision` is the one the change was made from. */
    'PUT /v1/organizations/:team/roles': {
        body: Pick<OrganizationRoles, 'roles' | 'revision'>;
        response: OrganizationRoles;
    };
    /** A device moves its roles to the Personal organization of its owner. Taken once for each device, `moved` is then `false`. */
    'POST /v1/roles/import': { body: { roles: DelegationRoleProfile[] }; response: { moved: boolean } };
}

/** The roles of a device as a list of an Organization holds them, with the model choices kept apart by older versions put into their roles. */
export const wholeRoles = (settings: DelegationSettings): DelegationRoleProfile[] =>
    delegationProfiles(settings).map(
        ({ models, ...role }): DelegationRoleProfile => ({ ...role, ...(models?.length && { models }) })
    );

export const builtinRoles = (): DelegationRoleProfile[] => wholeRoles({});

/** A built-in role nobody changed. */
export function isUntouchedRole(role: DelegationRoleProfile): boolean {
    const builtin = builtinRoles().find(({ id }) => id === role.id);
    return (
        builtin !== undefined &&
        role.label === builtin.label &&
        role.description === builtin.description &&
        !role.instructions &&
        !role.models?.length &&
        !role.deny &&
        !role.context &&
        !role.contextPolicy &&
        !role.assignable
    );
}

/** The role with what a device denies it and leaves out of its context added: its own choice only narrows, so it holds wherever the role comes from. */
export function narrowedRole(
    role: DelegationRoleProfile,
    own: Pick<DelegationRoleProfile, 'deny' | 'context' | 'contextPolicy'> | undefined
): DelegationRoleProfile {
    if (!own?.deny && !own?.context && !own?.contextPolicy) return role;
    const { deny: _deny, context: _context, contextPolicy: _policy, ...rest } = role;
    const deny = mergeToolDeny(role.deny, own.deny) as DelegationRoleProfile['deny'];
    const context = mergeContext(role.context, own.context) as DelegationRoleProfile['context'];
    const contextPolicy = mergeContextPolicy(role.contextPolicy, own.contextPolicy);
    return { ...rest, ...(deny && { deny }), ...(context && { context }), ...(contextPolicy && { contextPolicy }) };
}

/** The roles a task can be assigned to. */
export const assignableRoles = (roles: readonly DelegationRoleProfile[]): DelegationRoleProfile[] =>
    roles.filter(role => role.assignable && role.id !== 'default');

/** The built-in roles an Organization removed. */
export const removedRoles = (roles: readonly DelegationRoleProfile[]): DelegationRoleProfile[] =>
    builtinRoles().filter(builtin => !roles.some(({ id }) => id === builtin.id));

/**
 * The list with what a later device adds: the roles that are missing in it, and the built-in ones that only the device changed. What somebody wrote stays as it is, and an
 * untouched built-in role it does not have was removed on purpose.
 */
export const withMissingRoles = (
    roles: readonly DelegationRoleProfile[],
    later: readonly DelegationRoleProfile[]
): DelegationRoleProfile[] => [
    ...roles.map(role => (isUntouchedRole(role) ? (later.find(({ id }) => id === role.id) ?? role) : role)),
    ...later.filter(role => !isUntouchedRole(role) && !roles.some(({ id }) => id === role.id)),
];
