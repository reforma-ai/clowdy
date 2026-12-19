import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import styles from './Backends.module.css';

/** What a waiting browser sign-in shows: a browser prompt when loopback is active, or the manual code fallback. */
export function SignInWaiting({ code, loopback = false }: { code: string | undefined; loopback?: boolean }) {
    return (
        <Text variant="sm" color="secondary" role="status">
            {loopback ? (
                m.desktop_connections_continue_in_your_browser()
            ) : code ? (
                <>
                    {m.desktop_connections_type_this_code_in_your_browser()}
                    <span className={styles.code} data-verification-code>
                        {code}
                    </span>
                </>
            ) : (
                m.desktop_connections_opening_your_browser()
            )}
        </Text>
    );
}
