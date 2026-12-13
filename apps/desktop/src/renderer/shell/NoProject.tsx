import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { useRootStore } from '../stores';
import styles from './Message.module.css';
import { openAddProject } from './projectDialogs';

/** The empty state for a window without a project. */
export function NoProject() {
    const root = useRootStore();

    return (
        <div className={styles.message}>
            <Text variant="heading-2">{m.desktop_add_space()}</Text>
            <Text color="secondary">{m.desktop_space_empty()}</Text>
            <div className={styles.actions}>
                <Button color="primary" onPress={() => openAddProject(root)}>
                    {m.desktop_add_space_action()}
                </Button>
            </div>
        </div>
    );
}
