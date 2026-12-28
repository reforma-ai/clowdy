import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { InvitationCard } from '../features/agents/InvitationCard';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { useRootStore } from '../stores';
import styles from './Message.module.css';
import { ProjectSelect } from './ProjectSelect';
import { openAddProject } from './projectDialogs';

/** The empty state for a window without a project. */
export const NoProject = observer(function NoProject() {
    const root = useRootStore();
    const orgEmpty = root.organizations.length >= 2 && root.activeOrganization;

    return (
        <div className={styles.message}>
            <Text variant="heading-2">
                {orgEmpty ? m.web_no_spaces_in_organization({ organization: orgEmpty.name }) : m.desktop_add_space()}
            </Text>
            <Text color="secondary">{orgEmpty ? m.web_create_a_space_here_or_switch() : m.desktop_space_empty()}</Text>
            <div className={styles.actions}>
                <Button color="primary" onPress={() => openAddProject(root)}>
                    {orgEmpty ? m.web_create_space() : m.desktop_add_space_action()}
                </Button>
                {spaceSwitcher.modeIn(root.ui) === 'selector' && root.shownProjects.length > 0 && <ProjectSelect />}
            </div>
            {root.pendingInvitations.length > 0 && <InvitationCard />}
        </div>
    );
});
