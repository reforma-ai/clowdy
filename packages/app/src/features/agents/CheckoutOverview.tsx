import { Alert, AlertDescription, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { Archive, ArrowDown, Close, Copy, Folder, More, NewChat, Search, WorktreeFolder } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { untracked } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useCallback, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useAgents, useChatStream, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { isWorkspaceSetup, lastFailedSetup, type WorkspaceSetupCall, WorkspaceSetupCard } from '../../stream';
import { BranchPicker } from '../changes/BranchPicker';
import { useGitFacts } from '../changes/useGitFacts';
import { chatWritability } from '../chats/chatProvider';
import { isRunActive } from '../chats/chatRun';
import { WorkspaceSetupActions } from '../chats/WorkspaceSetupActions';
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
import {
    type CheckoutSelection,
    isPlaceReady,
    latestCheckoutWorkspace,
    type Place,
    placePath,
} from '../sidePanel/currentPlace';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone, useIsFolderGone } from '../spaceFolders/useFolderSetupState';
import { openInTerminal } from '../terminal/openInTerminal';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import { ArchiveList } from './ArchiveButton';
import { folderById, groupFolderOf } from './agentTree';
import styles from './CheckoutOverview.module.css';
import { CheckoutOverviewSummary } from './CheckoutOverviewSummary';
import { beginCheckoutPanelNavigation } from './checkoutPanelNavigation';
import { openNewChatIn } from './openNewChat';
import { archivedChatsOf } from './SpaceMenu';
import { samePath } from './workspaceChoice';

import type { Chat, ChatWorkspace, FolderWorktrees, StreamItem } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ProjectState, StreamStore } from '../../stores';

function checkoutArchive(project: ProjectState, { folder, workspace }: Place, byWorktree: boolean) {
    const { chats } = project;
    const { folders } = project.project;
    if (!workspace && !folders.some(candidate => candidate.id === folder.id)) return [];
    return archivedChatsOf(project).filter(chat => {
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

function latestPendingSetupItem(items: readonly StreamItem[]): (StreamItem & { body: WorkspaceSetupCall }) | undefined {
    const setupItem = items.findLast(item => isWorkspaceSetup(item.body));
    return setupItem && isWorkspaceSetup(setupItem.body) && setupItem.body.state !== 'done'
        ? (setupItem as StreamItem & { body: WorkspaceSetupCall })
        : undefined;
}

function workspaceSetupChat(
    project: ProjectState,
    folderId: string,
    workspace: ChatWorkspace,
    streams: StreamStore
): Chat | undefined {
    const candidates = [...project.chats.values()].filter(
        chat =>
            chat.orchestratorRunId !== undefined &&
            chat.workspace?.folderId === folderId &&
            (chat.workspace.id === workspace.id || samePath(chat.workspace.path, workspace.path))
    );
    if (candidates.length === 0) return undefined;

    const setupStateOf = (chat: Chat): 'present' | 'unknown' | 'absent' => {
        // Peek without tracking `streams.#streams`, because `useChatStream` adds new entries to that map during render.
        const stream = untracked(() => streams.peek(chat.orchestratorRunId!));
        if (!stream) return 'unknown';
        if (latestPendingSetupItem(stream.items)) return 'present';
        return stream.status === 'ready' || stream.status === 'failed' ? 'absent' : 'unknown';
    };
    const rank = (chat: Chat) => {
        const run = project.runs.get(chat.orchestratorRunId!);
        const active = isRunActive(run);
        const state = setupStateOf(chat);
        // Active runs with or potentially holding live setup outrank inactive ones, while loaded streams without a setup step fall through so another chat's stream can be checked.
        const priority = state === 'absent' ? 0 : active ? (state === 'present' ? 4 : 3) : state === 'present' ? 2 : 1;
        return {
            priority,
            active: active ? 1 : 0,
            unarchived: chat.archivedAt === undefined ? 1 : 0,
            failed: run?.status === 'failed' ? 1 : 0,
            run,
            chat,
        };
    };

    candidates.sort((a, b) => {
        const left = rank(a);
        const right = rank(b);
        if (left.priority !== right.priority) return right.priority - left.priority;
        if (left.active !== right.active) return right.active - left.active;
        if (left.unarchived !== right.unarchived) return right.unarchived - left.unarchived;
        if (left.active) {
            return (left.run?.startedAt ?? left.chat.createdAt) - (right.run?.startedAt ?? right.chat.createdAt);
        }
        if (left.failed !== right.failed) return right.failed - left.failed;
        return (right.run?.finishedAt ?? right.chat.updatedAt) - (left.run?.finishedAt ?? left.chat.updatedAt);
    });

    return candidates[0];
}

const PendingWorkspaceSetup = observer(function PendingWorkspaceSetup({
    project,
    folderId,
    workspace,
    transport,
}: {
    project: ProjectState;
    folderId: string;
    workspace: ChatWorkspace;
    transport: Transport;
}) {
    const root = useRootStore();
    const streams = typeof root.streamsFor === 'function' ? root.streamsFor({ transport }) : root.streams;
    const chat = workspaceSetupChat(project, folderId, workspace, streams);
    const stream = useChatStream(chat);
    // Track load completion on the active candidate so an empty stream re-renders and falls through to the next chat.
    void stream?.status;
    const run = chat?.orchestratorRunId ? project.runs.get(chat.orchestratorRunId) : undefined;
    const { agents, status: agentsStatus } = useAgents();
    const items = stream?.items ?? [];
    const setupItem = latestPendingSetupItem(items);
    const setupCall = setupItem?.body;
    const active = isRunActive(run);
    const writable = chat ? chatWritability(chat, run, agents, agentsStatus).writable : false;
    const canRetry =
        chat !== undefined &&
        chat.archivedAt === undefined &&
        setupItem !== undefined &&
        run?.status === 'failed' &&
        writable &&
        transport.capabilities?.setupRetry !== false &&
        lastFailedSetup(items)?.id === setupItem.id;
    const failureOf = useCallback(() => {
        if (!chat) return undefined;
        const current = project.chats.get(chat.id);
        const last = current?.orchestratorRunId ? project.runs.get(current.orchestratorRunId) : undefined;
        return current && !current.archivedAt && last?.status === 'failed'
            ? `${last.id}:${last.finishedAt}`
            : undefined;
    }, [project, chat]);

    if (!setupCall) {
        return (
            <Alert role="status">
                <AlertTitle>{m.desktop_conversation_worktree_not_prepared_yet()}</AlertTitle>
            </Alert>
        );
    }

    return (
        <WorkspaceSetupCard
            call={setupCall}
            active={active}
            actions={
                canRetry ? (
                    <WorkspaceSetupActions
                        chatId={chat.id}
                        canContinue={setupCall.setup.canContinue === true}
                        missingProgram={setupCall.setup.steps.find(step => step.state === 'error')?.missingProgram}
                        failureOf={failureOf}
                        transport={transport}
                    />
                ) : undefined
            }
        />
    );
});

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

    const { folders } = project.project;
    const folderIndex = folders.findIndex(candidate => candidate.id === checkout.folder.id);
    const currentFolder = folders[folderIndex];
    const folder = currentFolder ?? checkout.folder;
    const workspace = checkout.workspace
        ? latestCheckoutWorkspace(project.chats, folder.id, checkout.workspace)
        : undefined;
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
    const isFolderGone = useIsFolderGone(transport, project.id, folder.id) && !workspace;
    const unavailable = missing || isFolderGone || !currentFolder || !!actual?.missing || !!git?.gone;
    const repair = useFolderRepair(folder, !!currentFolder && !workspace && !isCloning && (unavailable || !!clone));
    const pending = !isPlaceReady(place);
    const facts = useGitFacts(project.id, unavailable ? undefined : place, transport);
    const status = facts?.status.value;
    const gitHead = status?.isRepository ? status.head : undefined;
    const description = isCloning
        ? m.desktop_settings_clone_pending()
        : clone
          ? m.desktop_space_folders_not_cloned()
          : unavailable
            ? workspace
                ? m.desktop_conversation_this_worktree_no_longer_exists()
                : m.desktop_conversation_this_folder_no_longer_exists()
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
        <div className={styles.scroll}>
            <div className={styles.checkout}>
                <header className={styles.header}>
                    <div className={styles.identity}>
                        <CheckoutTitle name={name} worktree={!!workspace} />
                        {branchLabel && (
                            <div className={styles.branch}>
                                {facts && gitHead && gitHead.kind !== 'unborn' ? (
                                    <BranchPicker facts={facts} label={branchLabel} triggerStyle="chip" />
                                ) : (
                                    <Chip tone="neutral">{branchLabel}</Chip>
                                )}
                                {copyBranch && (
                                    <Button
                                        className={styles.copyBranch}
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
                    <div className={styles.headerActions}>
                        <PopoverTrigger isOpen={archiveOpen} onOpenChange={setArchiveOpen}>
                            <Button
                                variant="filling"
                                size="sm"
                                iconOnly
                                aria-label={m.desktop_workspace_archive()}
                                tooltip={m.desktop_workspace_archive()}
                            >
                                <Archive aria-hidden="true" />
                            </Button>
                            {archiveOpen && (
                                <Popover placement="bottom end" spacing="xs" width={280}>
                                    <ArchiveList
                                        chats={checkoutArchive(project, place, ui.groupByWorktree)}
                                        onClose={() => setArchiveOpen(false)}
                                        showContext
                                        autoFocus
                                    />
                                </Popover>
                            )}
                        </PopoverTrigger>
                        <Button
                            variant="filled"
                            color="contrast"
                            size="sm"
                            isDisabled={(unavailable && !clone) || pending || isCloning}
                            onPress={() => openNewChatIn(project, ui, folder, workspace, checkout.daemonId)}
                        >
                            <NewChat aria-hidden="true" />
                            {m.desktop_conversation_new_chat()}
                        </Button>
                    </div>
                    <MenuTrigger>
                        <Button className={styles.path} variant="inline" size="unset" truncate>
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
                </header>
                {description ? (
                    <Alert role={isCloning ? 'status' : 'alert'}>
                        <AlertTitle>{description}</AlertTitle>
                    </Alert>
                ) : (
                    pending &&
                    workspace && (
                        <PendingWorkspaceSetup
                            project={project}
                            folderId={folder.id}
                            workspace={workspace}
                            transport={transport}
                        />
                    )
                )}
                {(clone || repair?.locate) && (
                    <div className={styles.recovery}>
                        {clone && (
                            <Button
                                variant="filled"
                                size="sm"
                                isPending={isCloning}
                                onPress={() => void spaceClones.clone(clone)}
                            >
                                <ArrowDown aria-hidden="true" />
                                {m.desktop_settings_clone_submit()}
                            </Button>
                        )}
                        {repair?.locate && (
                            <Button variant="filled" size="sm" onPress={repair.locate}>
                                <Search aria-hidden="true" />
                                {m.desktop_connections_locate()}
                            </Button>
                        )}
                    </div>
                )}
                {!unavailable && !pending && <CheckoutOverviewSummary place={place} facts={facts} />}
                <footer
                    className={styles.actions}
                    role="group"
                    aria-label={
                        workspace ? m.desktop_conversation_worktree_actions() : m.desktop_conversation_folder_actions()
                    }
                >
                    {inside
                        .filter(action => !action.isDisabled)
                        .map(action => (
                            <Button key={action.id} variant="filling" size="sm" onPress={action.run}>
                                {actionIcon(action)}
                                {action.label}
                            </Button>
                        ))}
                    {!unavailable && !pending && (
                        <Button variant="filling" size="sm" onPress={() => openQuickSearch(root)}>
                            <Search aria-hidden="true" />
                            {m.desktop_workspace_search()}
                        </Button>
                    )}
                    {(removal || repair?.remove) && (
                        <MenuTrigger>
                            <Button
                                className={styles.more}
                                variant="filling"
                                size="sm"
                                iconOnly
                                aria-label={m.desktop_conversation_more()}
                                tooltip={m.desktop_conversation_more()}
                            >
                                <More aria-hidden="true" />
                            </Button>
                            <Popover placement="bottom end" spacing="xs">
                                <Menu aria-label={m.desktop_conversation_more()} size="sm">
                                    {removal && (
                                        <MenuItem
                                            isDanger
                                            icon={removal.icon}
                                            text={removal.label}
                                            onAction={removal.run}
                                        />
                                    )}
                                    {repair?.remove && (
                                        <MenuItem
                                            isDanger
                                            icon={<Close aria-hidden="true" />}
                                            text={m.desktop_connections_remove_from_space()}
                                            onAction={repair.remove}
                                        />
                                    )}
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                    )}
                </footer>
            </div>
        </div>
    );
});

function CheckoutTitle({ name, worktree }: { name: string; worktree: boolean }) {
    return (
        <div className={styles.title}>
            {worktree ? <WorktreeFolder aria-hidden="true" /> : <Folder aria-hidden="true" />}
            <Text as="h2" variant="heading-3" wrap="anywhere">
                {name}
            </Text>
        </div>
    );
}

export function CheckoutUnavailableOverview({
    checkout,
    title,
    description,
    retry,
    action,
    connecting,
}: {
    checkout: CheckoutSelection;
    title: string;
    description?: string;
    retry?: () => void;
    action?: { label: string; onPress: () => void };
    connecting?: boolean;
}) {
    return (
        <div className={styles.scroll}>
            <div className={styles.checkout}>
                <header className={styles.header}>
                    <div className={styles.identity}>
                        <CheckoutTitle
                            name={folderNames([checkout.folder])[0] ?? checkout.title}
                            worktree={!!checkout.workspace}
                        />
                        {checkout.workspace?.branch && <Chip tone="neutral">{checkout.workspace.branch}</Chip>}
                    </div>
                    <Button variant="filled" color="contrast" size="sm" isDisabled>
                        <NewChat aria-hidden="true" />
                        {m.desktop_conversation_new_chat()}
                    </Button>
                    <Text as="code" className={styles.path} color="secondary" variant="code" wrap="anywhere">
                        {placePath(checkout)}
                    </Text>
                </header>
                <Alert role={connecting ? 'status' : 'alert'}>
                    <AlertTitle>{title}</AlertTitle>
                    {description && <AlertDescription>{description}</AlertDescription>}
                </Alert>
                {(action || retry) && (
                    <div className={styles.recovery}>
                        <Button size="sm" onPress={action?.onPress ?? retry}>
                            {action?.label ?? m.desktop_retry()}
                        </Button>
                    </div>
                )}
            </div>
        </div>
    );
}
