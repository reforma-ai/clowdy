import { hasExternalLinkOpener, isExternalUrl, openExternalUrl } from '@clowdy/lib/externalLink';

/**
 * Sends a click on a link that asks for another window to the registered opener: the one window of a native shell would load the page over the app and leave no way back.
 * Without an opener every click stays with the browser. Returns what stops it.
 */
export function interceptExternalLinks(doc: Document = document): () => void {
    const onClick = (event: MouseEvent) => {
        if (event.defaultPrevented || !hasExternalLinkOpener() || !(event.target instanceof Element)) return;

        const link = event.target.closest<HTMLAnchorElement>('a[href]');
        if (!link || link.hasAttribute('download') || !link.target || link.target === '_self') return;
        if (!isExternalUrl(link.href) || new URL(link.href).origin === doc.location.origin) return;

        event.preventDefault();
        openExternalUrl(link.href);
    };

    // On the way up, so a link that handles its own click keeps it.
    doc.addEventListener('click', onClick);
    return () => doc.removeEventListener('click', onClick);
}
