import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { ProjectIcon } from '../../shared/ProjectIcon';
import { useRootStore } from '../../stores';
import { newChatDefaults } from '../chats/newChatDefaults';
import { FolderWorktreesList } from '../worktrees';
import { BranchPrefixRow } from './BranchPrefixRow';
import { WorktreeStartRow } from './WorktreeStartRow';

const CHAT_WORKTREES = [
    {
        id: 'current',
        get label() {
            return m.desktop_settings_worktree_current_chat();
        },
    },
    {
        id: 'main',
        get label() {
            return m.desktop_settings_worktree_folder_checkout();
        },
    },
    {
        id: 'new',
        get label() {
            return m.desktop_settings_worktree_chat_new();
        },
    },
] as const;

export const WorktreesPage = observer(function WorktreesPage({
    headerTarget,
    footerTarget,
}: {
    headerTarget: HTMLElement | null;
    footerTarget: HTMLElement | null;
}) {
    const root = useRootStore();
    const { ui } = root;
    const target = ui.settingsWorktreeTarget;
    const current = root.activePlaceBinding()?.project.id ?? root.selectedProjectId;
    // A Space may have a checkout on each paired machine. Use the daemon project IDs so the saved settings and manager target the same checkout.
    const projects = root.allProjectIds().flatMap(id => {
        const project = root.projectById(id);
        return project?.folders.length ? [project] : [];
    });
    const choices = projects.map(project => {
        const daemonId = root.resolveDaemonId({ projectId: project.id });
        const showMachine =
            daemonId !== root.daemons.primaryId ||
            projects.some(other => other.id !== project.id && other.name === project.name);
        return {
            id: project.id,
            label: showMachine ? `${project.name} (${root.daemonLabel(daemonId)})` : project.name,
            project,
        };
    });
    const project =
        projects.find(project => project.id === (target?.projectId ?? current)) ??
        projects.find(project => !project.personal) ??
        projects[0];
    return (
        <SettingsLayout.Page
            description={m.desktop_settings_extra_set_worktree_defaults_and_manage_checkouts_by_space()}
        >
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={m.desktop_settings_extra_new_chat_worktree()}
                    description={m.desktop_settings_extra_where_the_new_chat_button_and_shortcut_start_a_chat()}
                >
                    <Select
                        aria-label={m.desktop_settings_extra_new_chat_worktree()}
                        size="sm"
                        items={CHAT_WORKTREES}
                        selectedKey={newChatDefaults.worktree}
                        onSelectionChange={(key: unknown) => {
                            const choice = CHAT_WORKTREES.find(option => option.id === key);
                            if (choice) newChatDefaults.setWorktree(choice.id);
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
                <WorktreeStartRow />
                <BranchPrefixRow />
            </SettingsLayout.Card>

            <Separator spacing={0} />

            <SettingsLayout.Section
                title={m.desktop_settings_extra_spaces_and_folders()}
                description={m.desktop_settings_extra_choose_a_space_to_manage_its_worktrees_and_set_up_individual_folders()}
                gap="xxl"
                action={
                    project && (
                        <Select
                            aria-label="Space"
                            size="sm"
                            icon={<ProjectIcon project={project} />}
                            items={choices}
                            selectedKey={project.id}
                            onSelectionChange={(key: unknown) => {
                                const next = choices.find(candidate => candidate.id === key);
                                if (next) ui.setSettingsWorktreeTarget(next.id);
                            }}
                        >
                            {item => (
                                <ListBoxItem
                                    id={item.id}
                                    text={item.label}
                                    icon={<ProjectIcon project={item.project} />}
                                />
                            )}
                        </Select>
                    )
                }
            >
                {project ? (
                    <FolderWorktreesList
                        key={project.id}
                        project={project}
                        headerTarget={headerTarget}
                        footerTarget={footerTarget}
                        targetFolderId={target?.projectId === project.id ? target.folderId : undefined}
                    />
                ) : (
                    <SettingsLayout.EmptyCard label={m.desktop_settings_extra_no_spaces_with_folders()} />
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
