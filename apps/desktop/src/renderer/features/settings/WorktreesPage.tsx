import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { ProjectIcon } from '../../shared/ProjectIcon';
import { useRootStore } from '../../stores';
import { newChatDefaults } from '../chats/newChatDefaults';
import { openManageWorktrees } from '../worktrees';
import { BranchPrefixRow } from './BranchPrefixRow';
import { openFolderSettings } from './projects/FolderWorkspaceDialog';
import { WorktreeStartRow } from './WorktreeStartRow';

const CHAT_WORKTREES = [
    { id: 'current', label: 'Current chat' },
    { id: 'main', label: 'Folder checkout' },
    { id: 'new', label: 'New worktree' },
] as const;

export const WorktreesPage = observer(function WorktreesPage() {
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
    const names = project ? folderNames(project.folders) : [];
    const folders = project?.folders.map((folder, index) => ({ ...folder, label: names[index] ?? folder.path })) ?? [];
    const folder =
        folders.find(folder => target?.projectId === project?.id && folder.id === target?.folderId) ?? folders[0];

    return (
        <SettingsLayout.Page description="Set worktree defaults and manage checkouts by space">
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title="New chat worktree"
                    description="Where the New chat button and shortcut start a chat"
                >
                    <Select
                        aria-label="New chat worktree"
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
                title="Spaces and folders"
                description="Choose a space to manage its worktrees and set up individual folders"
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
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            title="Checkouts"
                            description="Create, remove or tidy up worktrees across this space"
                        >
                            <Button size="sm" onPress={() => openManageWorktrees({ root, projectId: project.id })}>
                                Manage worktrees
                            </Button>
                        </SettingsLayout.Row>
                        {!project.personal && folder && (
                            <>
                                <SettingsLayout.Row title="Folder" description={folder.path}>
                                    <Select
                                        aria-label="Folder"
                                        size="sm"
                                        items={folders}
                                        selectedKey={folder.id}
                                        onSelectionChange={(key: unknown) => {
                                            const next = folders.find(candidate => candidate.id === key);
                                            if (next) ui.setSettingsWorktreeTarget(project.id, next.id);
                                        }}
                                    >
                                        {item => <ListBoxItem id={item.id} text={item.label} />}
                                    </Select>
                                </SettingsLayout.Row>
                                <SettingsLayout.Row
                                    title="Folder setup"
                                    description="Set the base branch, files to copy and setup command"
                                >
                                    <Button
                                        size="sm"
                                        onPress={() =>
                                            openFolderSettings({
                                                root,
                                                projectId: project.id,
                                                folderId: folder.id,
                                                name: folder.label,
                                                section: 'worktree',
                                            })
                                        }
                                    >
                                        Edit setup…
                                    </Button>
                                </SettingsLayout.Row>
                            </>
                        )}
                    </SettingsLayout.Card>
                ) : (
                    <SettingsLayout.EmptyCard label="No spaces with folders" />
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
