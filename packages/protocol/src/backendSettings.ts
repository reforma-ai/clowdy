import { z } from 'zod';

import { archiveRetentionSchema } from './archiveRetention';
import { delegationSettingsSchema } from './commands';
import { branchPrefixProblem } from './domain';

import type { OrganizationRoles } from './organizationRoles';

export const backendSettingsSchema = z
    .object({
        branchPrefix: z
            .string()
            .max(500)
            .refine(value => !branchPrefixProblem(value))
            .optional(),
        pullRequestAttribution: z.boolean().optional(),
        delegation: delegationSettingsSchema.optional(),
        archiveRetention: archiveRetentionSchema.optional(),
    })
    .strict();
export type BackendSettings = z.infer<typeof backendSettingsSchema>;
export type BackendSettingsScope = 'user' | 'team' | 'space';
export interface BackendSettingsDocument {
    values: BackendSettings;
    revision: number;
}
export interface BackendResolvedSettings {
    values: BackendSettings;
    /** Current client may edit Space overrides and team policy. Absent on older backends. */
    canEditPolicy?: boolean;
    sources: Partial<Record<keyof BackendSettings, BackendSettingsScope | 'default'>>;
    user: BackendSettingsDocument;
    team: BackendSettingsDocument;
    space: BackendSettingsDocument;
    /** The AI roles of the Organization of the Space. Absent on older backends. */
    roles?: OrganizationRoles;
}
/** What a client keeps of the user's own preferences: a JSON value under a name. The backend reads none of them, so a client can add one without a new backend. */
export type BackendPreferenceValues = Record<string, unknown>;
/** The name of a preference, such as `side-panel-order`. */
export const PREFERENCE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
export const PREFERENCE_LIMITS = { names: 200, bytes: 128 * 1024 } as const;
export interface BackendPreferences {
    values: BackendPreferenceValues;
    /** Grows with every change, zero before the first one. */
    revision: number;
}
export interface BackendPreferencesChange {
    /** The changed ones only: the others keep what they have, so two devices never undo each other's changes. */
    values: BackendPreferenceValues;
    /** Leaves alone those that have a value already: how a device offers the choices it had before it knew the account's. */
    onlyIfUnset?: boolean;
}
export interface BackendSettingsRoutes {
    /** The caller's own preferences, for all their devices. Clients only. */
    'GET /v1/preferences': { response: BackendPreferences };
    'PATCH /v1/preferences': { body: BackendPreferencesChange; response: BackendPreferences };
    'GET /v1/settings/user': { response: BackendSettingsDocument };
    'PUT /v1/settings/user': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/teams/:team/settings': { response: BackendSettingsDocument };
    'PUT /v1/teams/:team/settings': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/spaces/:space/settings': { response: BackendSettingsDocument };
    'PUT /v1/spaces/:space/settings': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/spaces/:space/settings/resolved': { response: BackendResolvedSettings };
}

export const TASK_RETENTION_DAYS = [7, 14, 30, 60, 90, 180] as const;
export const DEFAULT_TASK_ARCHIVE_DAYS = 14;
export const DEFAULT_TASK_DELETE_DAYS = 30;

export interface BackendTaskRetentionPolicy {
    archiveAfterDays: number | 'never';
    deleteAfterDays: number | 'never';
}

export interface BackendTaskRetentionSettings extends BackendTaskRetentionPolicy {
    revision: number;
    canEdit: boolean;
}

export interface BackendTaskRetentionPreview {
    /** Number of tasks already old enough to be affected by the proposed setting. */
    count: number;
    firstDeletionAt: number | null;
}

export interface BackendTaskAttachmentUsage {
    usedBytes: number;
    limitBytes: number | null;
    /** Tasks, comments, notes and other text of the Organization; absent when the backend does not limit it. */
    text?: { usedBytes: number; limitBytes: number };
}
