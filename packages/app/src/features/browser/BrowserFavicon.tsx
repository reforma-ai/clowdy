import { useState } from 'react';

import styles from './BrowserFavicon.module.css';

/** A rounded diamond: what stands for a page that has no icon of its own. */
const DIAMOND =
    'M156.812 55.4415L113.368 11.9969C97.3719 -3.99897 71.4374 -3.99897 55.4415 11.9969L11.9969 55.4415C-3.99897 71.4374 -3.99897 97.3719 11.9969 113.368L55.4415 156.812C71.4374 172.808 97.3719 172.808 113.368 156.812L156.812 113.368C172.808 97.3719 172.808 71.4374 156.812 55.4415Z';

/**
 * The icon of a browser tab: the page's own, or a muted diamond when it has none or it does not load, so that every tab has one and the name does not move when the page's icon comes.
 */
export function BrowserFavicon({ src }: { src?: string }) {
    // The address that did not load: a later one is tried again.
    const [failed, setFailed] = useState<string>();

    if (src && src !== failed)
        return <img className={styles.favicon} src={src} alt="" onError={() => setFailed(src)} />;

    return (
        <svg className={styles.placeholder} viewBox="0 0 169 169" aria-hidden="true" data-placeholder="">
            <path d={DIAMOND} fill="currentColor" />
        </svg>
    );
}
