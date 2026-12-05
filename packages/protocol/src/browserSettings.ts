export const BROWSER_SITE_ACCESS = ['ask', 'allow'] as const;
export type BrowserSiteAccess = (typeof BROWSER_SITE_ACCESS)[number];
export interface BrowserSettings {
    siteAccess: BrowserSiteAccess;
    revision: string;
}
