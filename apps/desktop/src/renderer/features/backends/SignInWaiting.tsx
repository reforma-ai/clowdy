import { Text } from '@clowdy/components/Text';

import styles from './Backends.module.css';

/** What a waiting browser sign-in shows: the code to type on the backend's page, once main has it. */
export function SignInWaiting({ code }: { code: string | undefined }) {
    return (
        <Text variant="sm" color="secondary" role="status">
            {code ? (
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
