import { Text } from '@clowdy/components/Text';

import styles from './Backends.module.css';

/** What a waiting browser sign-in shows: a browser prompt when loopback is active, or the manual code fallback. */
export function SignInWaiting({ code, loopback = false }: { code: string | undefined; loopback?: boolean }) {
    return (
        <Text variant="sm" color="secondary" role="status">
            {loopback ? (
                'Continue in your browser'
            ) : code ? (
                <>
                    {'Type this code in your browser: '}
                    <span className={styles.code} data-verification-code>
                        {code}
                    </span>
                </>
            ) : (
                'Opening your browser'
            )}
        </Text>
    );
}
