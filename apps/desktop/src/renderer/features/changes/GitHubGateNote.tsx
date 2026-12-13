import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import styles from './GitHubGateNote.module.css';

import type { GitHubGate } from './gitHubIdentityGate';

/** Why moves to GitHub wait, in one line, with Retry when reading the routed chats again may lift it. */
export function GitHubGateNote({ gate }: { gate: Extract<GitHubGate, { kind: 'blocked' }> }) {
    return (
        <div className={styles.note}>
            <Text variant="xs" color="secondary" role="note">
                {gate.reason}
            </Text>
            {gate.retry && (
                <Button size="xs" variant="bordered" color="secondary" onPress={gate.retry}>
                    {localizedMessages.common_retry()}
                </Button>
            )}
        </div>
    );
}
