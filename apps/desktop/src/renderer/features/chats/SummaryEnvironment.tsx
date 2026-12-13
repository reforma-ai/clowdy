import { PathText } from '@clowdy/components/PathText';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Folder, Version, WorktreeFolder } from '@clowdy/icons/14';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { ArchiveList } from '../agents/ArchiveButton';
import { ancestorChats } from '../agents/agentTree';
import { openNewChatIn } from '../agents/openNewChat';
import { chatWorktreeKey, worktreeKey } from '../agents/worktreeCards';
import { BranchPicker } from '../changes/BranchPicker';
import { PathMenu, placeTarget } from '../openWith';
import { isSideChat } from '../sideChats/sideChatsStore';
import { placePath } from '../sidePanel/currentPlace';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import { ChangesItem as SummaryRow } from './ChangesItem';
import styles from './SummaryBlocks.module.css';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { Chat } from '@clowdy/protocol';

/** What the branch row says of the HEAD: the branch's name, or where a detached or unborn HEAD stands. */
function headName(head: Extract<ReturnType<typeof summaryGitState>, { kind: 'repository' }>['status']['head']): string {
    if (head.kind === 'branch') return head.name;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : `${head.name}, no commits yet`;
}

/** The branch the place has checked out. A press opens the branch picker. */
export function BranchRow({
    git,
    status,
}: {
    git: SummaryGit;
    status: Extract<ReturnType<typeof summaryGitState>, { kind: 'repository' }>['status'];
}) {
    const { place } = git;
    const { head } = status;
    const name = headName(head);
    const canSwitch = head.kind !== 'unborn' && git.facts !== undefined;
    const pressRef = useRef<HTMLDivElement | null>(null);
    const [pickerSession, setPickerSession] = useState<object>();
    const previewGeneration = useRef(0);
    useEffect(
        () => () => {
            previewGeneration.current++;
        },
        []
    );
    const beginPreview = useCallback(() => {
        const current = ++previewGeneration.current;
        return () => current === previewGeneration.current;
    }, []);
    // Stable, as the picker reads its branches again whenever it is handed another function.
    const closePicker = useCallback(
        () => setPickerSession(current => (current === pickerSession ? undefined : current ? {} : undefined)),
        [pickerSession]
    );
    return (
        <SummaryRow
            icon={<Version />}
            detail={<PathText className={styles.path} path={name} emphasizeName={false} />}
            pressLabel={`Branch ${name}${place.workspace ? ', worktree' : ''}`}
            pressRef={pressRef}
            onPress={
                canSwitch
                    ? () => {
                          previewGeneration.current++;
                          setPickerSession({});
                      }
                    : undefined
            }
            after={
                pickerSession !== undefined &&
                git.facts && (
                    <Popover
                        triggerRef={pressRef}
                        isOpen
                        onOpenChange={open => {
                            if (!open) closePicker();
                        }}
                        placement="bottom start"
                        spacing="xs"
                        width={288}
                        aria-label={m.desktop_conversation_branches()}
                        shouldCloseOnInteractOutside={element => !element.closest('[data-branch-context-menu]')}
                    >
                        <BranchPicker
                            facts={git.facts}
                            label={name}
                            embeddedClose={closePicker}
                            beginPreview={beginPreview}
                        />
                    </Popover>
                )
            }
        >
            {m.desktop_branch_label()}
        </SummaryRow>
    );
}

/** The checkout the chat works in, with the same worktree actions as the Chats list. */
export function FolderRow({ git, pending }: { git: SummaryGit; pending: boolean }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const transport = useOptionalPlaceTransport();
    const home = homeFolder.forTransport(transport);
    const { place } = git;
    const { folder, workspace } = place;
    const rowRef = useRef<HTMLDivElement>(null);
    const [archiveOpen, setArchiveOpen] = useState(false);
    // A worktree that is not made yet has no path to show: the folder is what the chat stands in until its first turn.
    const path = pending ? folder.path : placePath(place);
    const target = placeTarget(project.id, place, '', 'directory');
    const key = workspace && worktreeKey(folder.id, workspace.path);
    const archived =
        archiveOpen && workspace
            ? project.chatList
                  .filter(
                      (chat): chat is Chat & { archivedAt: number } =>
                          chat.archivedAt !== undefined &&
                          (chat.workspace?.id === workspace.id || chatWorktreeKey(chat) === key) &&
                          !isSideChat(chat) &&
                          !ancestorChats(project.chats, chat.id).some(isSideChat)
                  )
                  .sort((a, b) => b.archivedAt - a.archivedAt)
            : [];
    const chatActions = workspace && {
        onNewChat: () => {
            const daemonId = root.resolveDaemonId({ projectId: project.id, workspaceId: workspace.id });
            openNewChatIn(project, ui, folder, workspace, daemonId === root.daemons.primaryId ? null : daemonId);
        },
        onArchive: () => setArchiveOpen(true),
    };

    return (
        <SummaryRow
            icon={workspace && !pending ? <WorktreeFolder /> : <Folder />}
            detail={<PathText className={styles.path} path={tildePath(path, home)} emphasizeName={false} />}
            pressLabel={`Folder ${git.folderName}, ${tildePath(path, home)}`}
            pressRef={rowRef}
            menu={
                pending
                    ? undefined
                    : {
                          label: `More for folder ${git.folderName}`,
                          opensOnPress: true,
                          fitContent: !!workspace,
                          render: controls => (
                              <PathMenu
                                  target={target}
                                  onClose={workspace ? controls.close : controls.done}
                                  label={
                                      workspace
                                          ? m.desktop_conversation_worktree_actions()
                                          : m.desktop_conversation_folder_actions()
                                  }
                                  chatActions={chatActions}
                                  extra={
                                      workspace &&
                                      worktreeMenuExtras({
                                          root,
                                          projectId: project.id,
                                          folderId: folder.id,
                                          path,
                                          workspaceId: workspace.id,
                                          previewLabel: git.branch,
                                      })
                                  }
                              />
                          ),
                      }
            }
            after={
                workspace &&
                !pending &&
                archiveOpen && (
                    <Popover
                        triggerRef={rowRef}
                        isOpen
                        onOpenChange={setArchiveOpen}
                        placement="right top"
                        spacing="xs"
                        width={280}
                    >
                        <ArchiveList chats={archived} onClose={() => setArchiveOpen(false)} showContext autoFocus />
                    </Popover>
                )
            }
        >
            {git.folderName}
        </SummaryRow>
    );
}
