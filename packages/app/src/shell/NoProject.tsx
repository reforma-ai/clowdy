import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { InvitationCard } from '../features/agents/InvitationCard';
import { useRootStore } from '../stores';
import styles from './Message.module.css';
import { openAddProject } from './projectDialogs';

/** The empty state for a window without a project. */
export const NoProject = observer(function NoProject() {
    const root = useRootStore();
    const orgEmpty = root.organizations.length >= 2 && root.activeOrganization;

    return (
        <div className={styles.message}>
            <Text variant="heading-2">{orgEmpty ? `No Spaces in ${orgEmpty.name}` : m.desktop_add_space()}</Text>
            <Text color="secondary">
                {orgEmpty
                    ? 'Create a Space in this Organization or switch Organizations above'
                    : m.desktop_space_empty()}
            </Text>
            <div className={styles.actions}>
                <Button color="primary" onPress={() => openAddProject(root)}>
                    {orgEmpty ? 'Create Space' : m.desktop_add_space_action()}
                </Button>
            </div>
            {root.pendingInvitations.length > 0 && <InvitationCard />}
        </div>
    );
});
