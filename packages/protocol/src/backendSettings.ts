import { z } from 'zod';

import { archiveRetentionSchema } from './archiveRetention';
import { delegationSettingsSchema } from './commands';
import { branchPrefixProblem } from './domain';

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
}
export interface BackendSettingsRoutes {
    'GET /v1/settings/user': { response: BackendSettingsDocument };
    'PUT /v1/settings/user': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/teams/:team/settings': { response: BackendSettingsDocument };
    'PUT /v1/teams/:team/settings': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/spaces/:space/settings': { response: BackendSettingsDocument };
    'PUT /v1/spaces/:space/settings': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /v1/spaces/:space/settings/resolved': { response: BackendResolvedSettings };
}
