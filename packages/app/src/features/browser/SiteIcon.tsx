import { cn } from '@clowdy/lib';
import { type ReactNode, useState } from 'react';

import styles from './SiteIcon.module.css';
import { siteIcons } from './siteIcons';

/**
 * The icon of the site an address leads to, as the browser's tab showed it when the person opened it (`siteIcons`), or `fallback` while the site was never opened or its icon does not load.
 * Read it from inside an observer: an icon learned later replaces the fallback.
 */
export function SiteIcon({
    url,
    fallback,
    className,
}: {
    url: string | null | undefined;
    fallback: ReactNode;
    className?: string;
}) {
    // The icon that did not load: another one, learned later, is tried.
    const [failed, setFailed] = useState<string>();
    const src = siteIcons.iconOf(url);

    if (src && src !== failed)
        return (
            <img
                className={cn(styles.icon, className)}
                src={src}
                alt=""
                aria-hidden="true"
                data-site-icon=""
                onError={() => setFailed(src)}
            />
        );

    return <>{fallback}</>;
}
