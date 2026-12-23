import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { CopyButton, copyWithFeedback } from '@clowdy/components/CopyButton';
import { GridList, GridListItem, Menu } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/8';
import { Archive, Close, Folder, Follow, NewChat, Search, WorktreeFolder } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import {
    actionIcon,
    actionItem,
    chosenPrograms,
    openActions,
    openEffects,
    useFolderGit,
    useFolderRepair,
    useOpenApps,
} from '../openWith';
import { openQuickSearch } from '../quickSearch/openQuickSearch';
import { isSideChat } from '../sideChats/sideChatsStore';
import { type CheckoutSelection, isPlaceReady, type Place, placePath } from '../sidePanel/currentPlace';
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

export function CheckoutOverview({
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
    const [popover, setPopover] = useState<'archive' | 'outside' | null>(null);
    const archiveRef = useRef<HTMLDivElement>(null);
    const outsideRef = useRef<HTMLDivElement>(null);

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
    const repair = useFolderRepair(folder, !!currentFolder && !workspace && missing);

    const unavailable = missing || !currentFolder || !!actual?.missing || !!git?.gone;
    const pending = !isPlaceReady(place);
    const description = unavailable
        ? workspace
            ? m.desktop_conversation_this_worktree_no_longer_exists()
            : m.desktop_conversation_this_folder_no_longer_exists()
        : pending
          ? m.desktop_conversation_worktree_not_prepared_yet()
          : undefined;
    const name = folderNames(currentFolder ? folders : [folder])[Math.max(0, folderIndex)] ?? path;
    const branch = git?.branch ?? actual?.branch ?? workspace?.branch;
    const detached = git?.detached ?? (actual && !actual.branch && Boolean(actual.head));
    const head = git?.detached ? git.branch : actual?.head;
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
        effects: openEffects,
        missing: unavailable || pending,
        git,
        inFiles: () => void openPlace('files'),
        inTerminal: () => void openPlace('terminal'),
    });
    const inside = actions.filter(action => action.group === 'inside');
    const outside = actions.filter(action => action.group === 'outside');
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
    const removeLabel = removal?.label ?? m.desktop_connections_remove_from_space();
    const close = () => setPopover(null);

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
                            <Chip
                                tone="neutral"
                                aria-label={
                                    copyBranch ? `${branchLabel}, ${m.desktop_workspace_copy_branch_name()}` : undefined
                                }
                                title={copyBranch ? undefined : branchLabel}
                                tooltip={
                                    copyBranch ? (
                                        <>
                                            {m.desktop_workspace_copy_branch_name()}
                                            <br />
                                            {branchLabel}
                                        </>
                                    ) : undefined
                                }
                                onPress={copyBranch}
                            >
                                {branchLabel}
                            </Chip>
                        )}
                    </div>
                    <div className={styles.checkoutPath}>
                        <Text as="code" variant="code" color="secondary" select="text" wrap="anywhere" title={path}>
                            {tildePath(path, homeFolder.forTransport(transport))}
                        </Text>
                        <CopyButton
                            value={path}
                            size="xs"
                            variant="filling"
                            aria-label={m.desktop_workspace_copy_path()}
                            tooltip={m.desktop_workspace_copy_path()}
                        />
                    </div>
                    {description && <Text color="secondary">{description}</Text>}
                </header>
                <div className={styles.checkoutPrimary}>
                    <Button
                        className={styles.checkoutButton}
                        variant="bordered"
                        size="md"
                        fullWidth
                        truncate
                        isDisabled={unavailable || pending}
                        onPress={() => openNewChatIn(project, ui, folder, workspace, checkout.daemonId)}
                    >
                        <NewChat aria-hidden="true" />
                        <Text truncate>{m.desktop_conversation_new_chat()}</Text>
                    </Button>
                    <Button
                        className={styles.checkoutButton}
                        variant="bordered"
                        size="md"
                        fullWidth
                        truncate
                        isDisabled={unavailable || pending}
                        onPress={() => openQuickSearch(root)}
                    >
                        <Search aria-hidden="true" />
                        <Text truncate>{m.desktop_workspace_search()}</Text>
                    </Button>
                </div>
                <GridList
                    className={styles.checkoutActions}
                    layout="grid"
                    size="md"
                    selectionMode="none"
                    aria-label={
                        workspace ? m.desktop_conversation_worktree_actions() : m.desktop_conversation_folder_actions()
                    }
                >
                    {inside.map(action => (
                        <GridListItem
                            key={action.id}
                            id={action.id}
                            text={action.label}
                            icon={actionIcon(action)}
                            isDisabled={action.isDisabled}
                            onAction={action.run}
                        />
                    ))}
                    {outside.length > 0 && (
                        <GridListItem
                            id="outside"
                            ref={outsideRef}
                            text={m.desktop_connections_open_in_menu()}
                            icon={<Follow aria-hidden="true" />}
                            endAffix={<ChevronRight aria-hidden="true" />}
                            isDisabled={outside.every(action => action.isDisabled)}
                            render={props => (
                                <div {...props} aria-haspopup="menu" aria-expanded={popover === 'outside'} />
                            )}
                            onAction={() => setPopover('outside')}
                        />
                    )}
                    <GridListItem
                        id="archive"
                        ref={archiveRef}
                        text={m.desktop_settings_copy_archived_chats()}
                        icon={<Archive aria-hidden="true" />}
                        endAffix={<ChevronRight aria-hidden="true" />}
                        render={props => <div {...props} aria-expanded={popover === 'archive'} />}
                        onAction={() => setPopover('archive')}
                    />
                    {repair?.locate && (
                        <GridListItem
                            id="locate"
                            text={m.desktop_connections_locate()}
                            icon={<Search aria-hidden="true" />}
                            onAction={repair.locate}
                        />
                    )}
                </GridList>
                {(removal || repair?.remove) && (
                    <footer className={styles.checkoutFooter}>
                        <Button
                            className={styles.checkoutButton}
                            variant="filling"
                            color="danger"
                            size="md"
                            fullWidth
                            truncate
                            tooltip={removeLabel}
                            onPress={removal ? removal.run : repair?.remove}
                        >
                            {removal ? removal.icon : <Close aria-hidden="true" />}
                            <Text truncate>{removeLabel}</Text>
                        </Button>
                    </footer>
                )}
                {popover === 'archive' && (
                    <Popover
                        triggerRef={archiveRef}
                        isOpen
                        onOpenChange={open => !open && close()}
                        placement="bottom start"
                        spacing="xs"
                        width={280}
                    >
                        <ArchiveList
                            chats={checkoutArchive(project, place, ui.groupByWorktree)}
                            onClose={close}
                            showContext
                            autoFocus
                        />
                    </Popover>
                )}
                {popover === 'outside' && (
                    <Popover
                        triggerRef={outsideRef}
                        isOpen
                        onOpenChange={open => !open && close()}
                        placement="bottom start"
                        spacing="xs"
                    >
                        <PopoverScroll>
                            <Menu
                                aria-label={m.desktop_workspace_open_in()}
                                size="sm"
                                autoFocus="first"
                                onAction={key => {
                                    close();
                                    outside.find(action => action.id === key)?.run();
                                }}
                            >
                                {outside.map(actionItem)}
                            </Menu>
                        </PopoverScroll>
                    </Popover>
                )}
            </div>
        </div>
    );
}
