import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight } from '@clowdy/icons/8';
import { Archive, ArrowDown, Close, Copy, Folder, NewChat, Search, WorktreeFolder } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { BranchPicker } from '../changes/BranchPicker';
import { useGitFacts } from '../changes/useGitFacts';
import { openInFiles } from '../files/openInFiles';
import {
    actionIcon,
    actionItem,
    chosenPrograms,
    OpenInSubmenu,
    openActions,
    openEffects,
    useFolderGit,
    useFolderRepair,
    useOpenApps,
} from '../openWith';
import { openQuickSearch } from '../quickSearch/openQuickSearch';
import { isSideChat } from '../sideChats/sideChatsStore';
import { type CheckoutSelection, isPlaceReady, type Place, placePath } from '../sidePanel/currentPlace';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone, useIsFolderGone } from '../spaceFolders/useFolderSetupState';
import { openInTerminal } from '../terminal/openInTerminal';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import { ArchiveList } from './ArchiveButton';
import { ancestorChats, folderById, groupFolderOf } from './agentTree';
import { beginCheckoutPanelNavigation } from './checkoutPanelNavigation';
import { openNewChatIn } from './openNewChat';
import styles from './Screen.module.css';
import { archivedChatsOf } from './SpaceMenu';
import { samePath } from './workspaceChoice';

import type { FolderWorktrees } from '@clowdy/protocol';
import type { ProjectState } from '../../stores';

function checkoutArchive(project: ProjectState, { folder, workspace }: Place, byWorktree: boolean) {
    const { chats } = project;
    const { folders } = project.project;
    if (!workspace && !folders.some(candidate => candidate.id === folder.id)) return [];
    return archivedChatsOf(project).filter(chat => {
        if (isSideChat(chat) || ancestorChats(chats, chat.id).some(isSideChat)) return false;
        if (workspace)
            return (
                chat.workspace?.folderId === folder.id &&
                (chat.workspace.id === workspace.id || samePath(chat.workspace.path, workspace.path))
            );
        if (!byWorktree) return groupFolderOf(chats, folders, chat.id) === folder.id;
        const owner =
            folders.find(candidate => candidate.id === chat.workspace?.folderId) ?? folderById(folders, chat.folderId);
        return owner.id === folder.id;
    });
}

export const CheckoutOverview = observer(function CheckoutOverview({
    checkout,
    missing,
    worktrees,
}: {
    checkout: CheckoutSelection;
    missing: boolean;
    worktrees?: readonly FolderWorktrees[];
}) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const transport = usePlaceTransport();
    const [archiveOpen, setArchiveOpen] = useState(false);

    const { workspace } = checkout;
    const { folders } = project.project;
    const folderIndex = folders.findIndex(candidate => candidate.id === checkout.folder.id);
    const currentFolder = folders[folderIndex];
    const folder = currentFolder ?? checkout.folder;
    const place = { folder, workspace };
    const path = placePath(place);
    const actual = worktrees
        ?.find(group => group.folderId === folder.id)
        ?.worktrees.find(tree =>
            workspace
                ? !tree.main && (tree.workspaceId === workspace.id || samePath(tree.path, workspace.path))
                : tree.main
        );
    const git = useFolderGit(project.id, folder.id, workspace, !!currentFolder);
    const apps = useOpenApps();
    // The page can be open while its folder disappears from the disk.
    const setup = useFolderClone(transport, project.id, workspace ? undefined : currentFolder);
    const clone = setup?.hasFiles ? undefined : setup;
    const isCloning = Boolean(clone && (clone.cloning || spaceClones.isRunning(project.id, folder.id)));
    const repair = useFolderRepair(folder, !!currentFolder && !workspace && !isCloning && (missing || !!clone));

    const isFolderGone = useIsFolderGone(transport, project.id, folder.id) && !workspace;
    const unavailable = missing || isFolderGone || !currentFolder || !!actual?.missing || !!git?.gone;
    const pending = !isPlaceReady(place);
    const facts = useGitFacts(project.id, unavailable ? undefined : place, transport);
    const status = facts?.status.value;
    const gitHead = status?.isRepository ? status.head : undefined;
    const description = clone
        ? m.desktop_space_folders_not_cloned()
        : unavailable
          ? workspace
              ? m.desktop_conversation_this_worktree_no_longer_exists()
              : m.desktop_conversation_this_folder_no_longer_exists()
          : pending
            ? m.desktop_conversation_worktree_not_prepared_yet()
            : undefined;
    const name = folderNames(currentFolder ? folders : [folder])[Math.max(0, folderIndex)] ?? path;
    const branch =
        gitHead && gitHead.kind !== 'detached' ? gitHead.name : (git?.branch ?? actual?.branch ?? workspace?.branch);
    const detached = gitHead
        ? gitHead.kind === 'detached'
        : (git?.detached ?? (actual && !actual.branch && Boolean(actual.head)));
    const head = gitHead?.kind === 'detached' ? gitHead.commit.slice(0, 7) : git?.detached ? git.branch : actual?.head;
    const branchLabel = detached
        ? head
            ? m.desktop_detached_at_name({ name: head })
            : m.desktop_conversation_detached_head()
        : branch;
    const copyBranch =
        branch && !detached
            ? () => copyWithFeedback(branch, () => toast.success({ message: m.desktop_workspace_branch_name_copied() }))
            : undefined;
    const openPlace = async (tab: 'files' | 'terminal') => {
        const isCurrent = beginCheckoutPanelNavigation(root, ui, project.id);
        if (tab === 'terminal') await openInTerminal(root, project.id, place, '', isCurrent);
        else if (!(await openInFiles(root, project.id, place, '', { isCurrent })) && isCurrent())
            toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() });
    };
    const actions = openActions({
        target: { path, relative: '', kind: 'directory' },
        programs: chosenPrograms(apps),
        effects: {
            ...openEffects,
            copy: value =>
                copyWithFeedback(value, () => toast.success({ message: m.desktop_connections_path_copied() })),
        },
        missing: unavailable || pending,
        git,
        inFiles: () => void openPlace('files'),
        inTerminal: root.ui.hasPanelTab('terminal') ? () => void openPlace('terminal') : undefined,
    });
    const inside = actions.filter(action => action.group === 'inside');
    const copies = actions.filter(action => action.group === 'copy');
    const outside = actions.filter(action => action.group === 'outside');
    const runPathAction = (key: string) => actions.find(action => action.id === key)?.run();
    const removal =
        currentFolder &&
        workspace &&
        worktreeMenuExtras({
            root,
            projectId: project.id,
            folderId: folder.id,
            path: actual?.path ?? path,
            workspaceId: workspace.id,
            preview: actual,
            previewLabel: branch,
        })[0];
    return (
        <div className={styles.checkoutScroll}>
            <div className={styles.checkout}>
                <header className={styles.checkoutHeader}>
                    <div className={styles.checkoutTitle}>
                        {workspace ? <WorktreeFolder aria-hidden="true" /> : <Folder aria-hidden="true" />}
                        <Text as="h2" variant="heading-3" wrap="anywhere">
                            {name}
                        </Text>
                        {branchLabel && (
                            <div className={styles.checkoutBranch}>
                                {facts && gitHead && gitHead.kind !== 'unborn' ? (
                                    <BranchPicker facts={facts} label={branchLabel} triggerStyle="chip" />
                                ) : (
                                    <Chip tone="neutral">{branchLabel}</Chip>
                                )}
                                {copyBranch && (
                                    <Button
                                        className={styles.checkoutCopyBranch}
                                        variant="filling"
                                        size="xs"
                                        iconOnly
                                        aria-label={m.desktop_workspace_copy_branch_name()}
                                        tooltip={m.desktop_workspace_copy_branch_name()}
                                        onPress={copyBranch}
                                    >
                                        <Copy aria-hidden="true" />
                                    </Button>
                                )}
                            </div>
                        )}
                    </div>
                    <MenuTrigger>
                        <Button className={styles.checkoutPath} variant="inline" size="unset" truncate>
                            <Text as="code" variant="code" color="secondary" truncate>
                                {tildePath(path, homeFolder.forTransport(transport))}
                            </Text>
                            <ChevronDown aria-hidden="true" />
                        </Button>
                        <Popover placement="bottom start" spacing="xs">
                            <PopoverScroll>
                                <Menu
                                    aria-label={m.desktop_workspace_path()}
                                    size="sm"
                                    onAction={key => runPathAction(String(key))}
                                >
                                    {copies.map(actionItem)}
                                    <OpenInSubmenu actions={outside} onAction={runPathAction} separate={false} />
                                </Menu>
                            </PopoverScroll>
                        </Popover>
                    </MenuTrigger>
                    {description && <Text color="secondary">{description}</Text>}
                </header>
                <div
                    className={styles.checkoutActions}
                    role="group"
                    aria-label={
                        workspace ? m.desktop_conversation_worktree_actions() : m.desktop_conversation_folder_actions()
                    }
                >
                    <Button
                        className={styles.checkoutButton}
                        variant="bordered"
                        fullWidth
                        truncate
                        isDisabled={(unavailable && !clone) || pending}
                        onPress={() => openNewChatIn(project, ui, folder, workspace, checkout.daemonId)}
                    >
                        <NewChat aria-hidden="true" />
                        <Text truncate>{m.desktop_conversation_new_chat()}</Text>
                    </Button>
                    <PopoverTrigger isOpen={archiveOpen} onOpenChange={setArchiveOpen}>
                        <Button className={styles.checkoutButton} variant="bordered" fullWidth truncate>
                            <Archive aria-hidden="true" />
                            <Text truncate>{m.desktop_settings_copy_archived_chats()}</Text>
                            <ChevronRight aria-hidden="true" />
                        </Button>
                        {archiveOpen && (
                            <Popover placement="bottom start" spacing="xs" width={280}>
                                <ArchiveList
                                    chats={checkoutArchive(project, place, ui.groupByWorktree)}
                                    onClose={() => setArchiveOpen(false)}
                                    showContext
                                    autoFocus
                                />
                            </Popover>
                        )}
                    </PopoverTrigger>
                    {inside.map(action => (
                        <Button
                            key={action.id}
                            className={styles.checkoutButton}
                            variant="bordered"
                            fullWidth
                            truncate
                            isDisabled={action.isDisabled}
                            onPress={action.run}
                        >
                            {actionIcon(action)}
                            <Text truncate>{action.label}</Text>
                        </Button>
                    ))}
                    <Button
                        className={styles.checkoutButton}
                        variant="bordered"
                        fullWidth
                        truncate
                        isDisabled={unavailable || pending}
                        onPress={() => openQuickSearch(root)}
                    >
                        <Search aria-hidden="true" />
                        <Text truncate>{m.desktop_workspace_search()}</Text>
                    </Button>
                    {clone && (
                        <Button
                            className={styles.checkoutButton}
                            variant="bordered"
                            fullWidth
                            truncate
                            isPending={isCloning}
                            onPress={() => void spaceClones.clone(clone)}
                        >
                            <ArrowDown aria-hidden="true" />
                            <Text truncate>{m.desktop_settings_clone_submit()}</Text>
                        </Button>
                    )}
                    {repair?.locate && (
                        <Button
                            className={styles.checkoutButton}
                            variant="bordered"
                            fullWidth
                            truncate
                            onPress={repair.locate}
                        >
                            <Search aria-hidden="true" />
                            <Text truncate>{m.desktop_connections_locate()}</Text>
                        </Button>
                    )}
                    {removal && (
                        <Button
                            className={`${styles.checkoutButton} ${styles.checkoutRemove}`}
                            variant="bordered"
                            fullWidth
                            truncate
                            onPress={removal.run}
                        >
                            {removal.icon}
                            <Text truncate>{removal.label}</Text>
                        </Button>
                    )}
                </div>
                {repair?.remove && (
                    <footer className={styles.checkoutFooter}>
                        <Button variant="filling" color="danger" size="md" truncate onPress={repair.remove}>
                            <Close aria-hidden="true" />
                            <Text truncate>{m.desktop_connections_remove_from_space()}</Text>
                        </Button>
                    </footer>
                )}
            </div>
        </div>
    );
});
