import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';

import { useFolderGit } from '../openWith';
import { BranchStashEntry } from './BranchStash';
import styles from './ChangesSidebar.module.css';
import { CommitBox } from './CommitBox';
import { SourceControl } from './SourceControl';

import type { ChatId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceChanges } from './PlaceChanges';

/**
 * The sidebar of the tab, at the right of the diffs: the checked-out branch, sync and comparison actions, the pull request, the stash of the current branch when it has one, and the commit box. The facts at the top open the menu
 * of Fetch, Pull, Push and PR creation (`RemoteMenu`). Existing pull requests use the shared chip. `toggle` hides the sidebar from its header.
 */
type ChangesSidebarProps = {
    model: PlaceChanges;
    place: Place;
    projectId: string;
    chatId?: ChatId;
    toggle: ReactNode;
    floating?: boolean;
};

export function ChangesSidebar(props: ChangesSidebarProps) {
    return <NativeChangesSidebar {...props} />;
}

const NativeChangesSidebar = observer(function NativeChangesSidebar({
    model,
    place,
    projectId,
    chatId,
    toggle,
    floating = false,
}: ChangesSidebarProps) {
    const { facts } = model;
    const git = useFolderGit(projectId, place.folder.id, place.workspace);
    const status = facts.status.value;
    const currentBranch =
        !git?.gone && status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;

    return (
        <Panel
            side="right"
            className={cn(styles.sidebar, floating && styles.floating)}
            aria-label={m.desktop_workspace_changes_sidebar()}
        >
            <PanelHeader>
                <Text weight="medium" truncate>
                    {m.desktop_workspace_source_control()}
                </Text>
                {toggle && <PanelHeader.Actions>{toggle}</PanelHeader.Actions>}
            </PanelHeader>

            <Scrollable className={styles.body} contentClass={styles.bodyContent}>
                <SourceControl
                    facts={facts}
                    place={place}
                    git={git}
                    projectId={projectId}
                    chatId={chatId}
                    className={styles.facts}
                />

                {!git?.gone && currentBranch !== undefined && <BranchStashEntry facts={facts} branch={currentBranch} />}

                {!git?.gone && <CommitBox model={model} place={place} />}
            </Scrollable>
        </Panel>
    );
});
