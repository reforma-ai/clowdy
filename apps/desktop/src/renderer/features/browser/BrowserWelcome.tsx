import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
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
                    {m.desktop_connections_stay_signed_in_to_your_sites()}
                </h2>
                <p className={styles.description}>
                    {m.desktop_connections_import_cookies_and_supported_site_data_from_another_browser_on_this_computer()}
                </p>
                <ul className={styles.points}>
                    <li>{m.desktop_connections_passwords_aren_t_imported()}</li>
                    <li>{m.desktop_connections_import_is_performed_on_this_computer()}</li>
                    <li>{m.desktop_connections_some_sites_may_still_ask_you_to_sign_in()}</li>
                </ul>
                <div className={styles.actions}>
                    <Button variant="filled" color="contrast" size="sm" onPress={onImport} autoFocus>
                        {m.desktop_connections_import_browser_data()}
                    </Button>
                    <Button variant="filled" color="secondary" size="sm" onPress={onLater}>
                        {m.desktop_connections_not_now()}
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
                        {m.desktop_connections_don_t_ask_again()}
                    </Button>
                </div>
            </div>
        </section>
    );
}
