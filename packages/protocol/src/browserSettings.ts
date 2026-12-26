import { z } from 'zod';

export const BROWSER_SITE_ACCESS = ['ask', 'allow'] as const;
export type BrowserSiteAccess = (typeof BROWSER_SITE_ACCESS)[number];

/** What an agent reads when it reaches for the browser while the user has turned it off in Settings. */
export const BROWSER_DISABLED_MESSAGE = 'The built-in browser is turned off in Settings';

/**
 * The browser's settings. `enabled` is the switch of Settings → Browser: off hides the Browser tab and every way to it, and the daemon stops
 * offering the embedded browser through `computer_js`. Every read rotates `revision`; a write must carry the one its caller read last.
 */
export interface BrowserSettings {
    siteAccess: BrowserSiteAccess;
    enabled: boolean;
    revision: string;
}

/** The body of `POST /v1/browser-settings`: at least one of `siteAccess` and `enabled`, and the revision the caller read last. */
export const browserSettingsUpdateSchema = z
    .object({
        siteAccess: z.enum(BROWSER_SITE_ACCESS).optional(),
        enabled: z.boolean().optional(),
        revision: z.uuid(),
    })
    .refine(value => value.siteAccess !== undefined || value.enabled !== undefined, {
        message: 'Set siteAccess or enabled',
    });
export type BrowserSettingsUpdate = z.infer<typeof browserSettingsUpdateSchema>;
