import { Button } from '@clowdy/components/Button';
import { BrowserChrome, BrowserEdge, BrowserFirefox, BrowserSafari } from '@clowdy/icons/assets';

import styles from './BrowserWelcome.module.css';
import { dismissBrowserImportOffer } from './browserImportOffer';

/** Introduce the local import inside the browser, before an empty page occupies its session. */
export function BrowserWelcome({
    isOpen,
    onLater,
    onImport,
}: {
    isOpen: boolean;
    onLater: () => void;
    onImport: () => void;
}) {
    if (!isOpen) return null;
    return (
        <section
            className={styles.overlay}
            data-browser-page-overlay
            aria-labelledby="browser-import-welcome-title"
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    onLater();
                }
            }}
        >
            <div className={styles.card}>
                <div className={styles.icons} aria-hidden>
                    <BrowserChrome size={28} />
                    <BrowserEdge size={28} />
                    <BrowserFirefox size={28} />
                    <BrowserSafari size={28} />
                </div>
                <h2 id="browser-import-welcome-title" className={styles.title}>
                    Stay signed in to your sites
                </h2>
                <p className={styles.description}>
                    Import cookies and supported site data from another browser on this computer
                </p>
                <ul className={styles.points}>
                    <li>Passwords aren’t imported</li>
                    <li>Import is performed on this computer</li>
                    <li>Some sites may still ask you to sign in</li>
                </ul>
                <div className={styles.actions}>
                    <Button variant="filled" color="contrast" size="sm" onPress={onImport} autoFocus>
                        Import browser data
                    </Button>
                    <Button variant="filled" color="secondary" size="sm" onPress={onLater}>
                        Not now
                    </Button>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        className={styles.dismiss}
                        onPress={() => {
                            dismissBrowserImportOffer();
                            onLater();
                        }}
                    >
                        Don’t ask again
                    </Button>
                </div>
            </div>
        </section>
    );
}
