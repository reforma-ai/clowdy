import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';

import styles from './App.module.css';

/** A static page that proves the backend serves its web assets. It reads no data and has no sign-in. */
export function App() {
    return (
        <main className={styles.page}>
            <Card variant="bordered" className={styles.card}>
                <Box gap="sm" padding="xl">
                    <Text variant="heading-4" as="h1">
                        Clowdy backend
                    </Text>
                    <Text color="secondary" as="p">
                        This backend serves its web pages. Sign-in and administration come in a later version
                    </Text>
                </Box>
            </Card>
        </main>
    );
}
