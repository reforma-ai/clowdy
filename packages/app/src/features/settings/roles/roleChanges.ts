import type { DelegationRoleProfile } from '@clowdy/protocol';

/** What the editor of a role changes. */
const FIELDS = [
    'label',
    'description',
    'instructions',
    'models',
    'assignable',
    'deny',
    'context',
    'contextPolicy',
] as const satisfies readonly (keyof DelegationRoleProfile)[];

export type RoleField = (typeof FIELDS)[number];

/** A value as text to compare. The keys of a saved role come in any order, and nothing chosen is the same however it is written. */
export const contentOf = (value: unknown): string =>
    JSON.stringify(value, (_key, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
            : item
    ) ?? '';

const isSame = (a: DelegationRoleProfile, b: DelegationRoleProfile, field: RoleField): boolean => {
    const text = ({ [field]: value }: DelegationRoleProfile) =>
        !value || (Array.isArray(value) && value.length === 0) ? '' : contentOf(value);
    return text(a) === text(b);
};

/**
 * What a person changed in a role, put over the role as it is now: others may have changed it since the editor opened. `conflicts` are the fields both changed, in which
 * the person's value replaces the one of now.
 */
export function changedRole(
    opened: DelegationRoleProfile,
    draft: DelegationRoleProfile,
    now: DelegationRoleProfile | undefined
): { role: DelegationRoleProfile; conflicts: RoleField[] } {
    if (!now) return { role: draft, conflicts: [] };
    const changed = FIELDS.filter(field => !isSame(opened, draft, field));
    const role: Record<string, unknown> = { ...now };
    for (const field of changed) {
        if (draft[field] === undefined) delete role[field];
        else role[field] = draft[field];
    }
    return {
        role: role as DelegationRoleProfile,
        conflicts: changed.filter(field => !isSame(opened, now, field) && !isSame(draft, now, field)),
    };
}
