import { interceptExternalLinks } from '@clowdy/app/platform/externalLinkClicks';
import { registerMobilePlatformHooks } from '@clowdy/app/platform/mobileHooks';
import { toast } from '@clowdy/components/Toast';

/** The hosts whose pages are real. The repositories, trackers and previews of the scenario are made up. */
const REAL_HOSTS = ['clowdy.app', 'docs.clowdy.app'];
const REAL_REPOSITORY = 'https://github.com/reforma-ai/clowdy';

export function isRealPage(url: string): boolean {
    return REAL_HOSTS.includes(new URL(url).host) || url.startsWith(REAL_REPOSITORY);
}

/** Keeps the made-up links of the scenario in the page, and tells the app where the demo keeps the page of HTML previews. */
export function installLinks(): void {
    registerMobilePlatformHooks({
        openExternalUrl: url => {
            if (isRealPage(url)) window.open(url, '_blank', 'noopener,noreferrer');
            else toast.info({ message: 'This link is part of the demo and leads nowhere' });
        },
        previewFramePath: new URL('preview-frame.html', document.baseURI).href,
    });
    interceptExternalLinks();
}
