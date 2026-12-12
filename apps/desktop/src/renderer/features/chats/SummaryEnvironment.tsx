import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuItem } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import { Copy, Folder, NewChat, Version, WorktreeFolder } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi } from '../../stores';
import { openNewChatIn } from '../agents/openNewChat';
import { BranchPicker } from '../changes/BranchPicker';
import { branchLink, openEffects, PathMenu, placeTarget, useFolderGit } from '../openWith';
import { placePath } from '../sidePanel/currentPlace';
import { ChangesItem as SummaryRow } from './ChangesItem';
import styles from './SummaryBlocks.module.css';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { SummaryMenuControls } from './SummaryRow';

/** What the branch row says of the HEAD: the branch's name, or where a detached or unborn HEAD stands. */
function headName(head: Extract<ReturnType<typeof summaryGitState>, { kind: 'repository' }>['status']['head']): string {
    if (head.kind === 'branch') return head.name;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : `${head.name}, no commits yet`;
}

/** The branch actions for the chat’s place. */
function BranchMenu({
    git,
    branch,
    canSwitch,
    controls,
    onSwitch,
}: {
    git: SummaryGit;
    branch: string | undefined;
    canSwitch: boolean;
    controls: SummaryMenuControls;
    onSwitch: () => void;
}) {
    const project = useProjectState();
    const ui = useProjectUi();
    const { place } = git;
    const { workspace } = place;
    const folderGit = useFolderGit(project.id, place.folder.id, workspace);
    const link = branch ? branchLink(folderGit, branch) : undefined;
    const run = (key: string) => {
        if (key === 'switch') {
            controls.close();
            onSwitch();

            return;
        }

        controls.done();

        if (key === 'newChat') openNewChatIn(project, ui, place.folder, workspace);
        else if (key === 'copyBranch' && branch)
            copyWithFeedback(branch, () => toast.success({ message: 'Branch name copied' }));
        else if (key === 'github' && link) openEffects.openUrl(link);
    };

    return (
        <PopoverScroll>
            <Menu aria-label="Branch actions" size="sm" onAction={key => run(String(key))}>
                {workspace && (
                    <MenuItem id="newChat" icon={<NewChat aria-hidden="true" />} textValue="New chat in this worktree">
                        New chat in this worktree
                    </MenuItem>
                )}
                {canSwitch && (
                    <MenuItem id="switch" icon={<Version aria-hidden="true" />} textValue="Switch branch…">
                        Switch branch…
                    </MenuItem>
                )}
                {branch && (
                    <MenuItem id="copyBranch" icon={<Copy aria-hidden="true" />} textValue="Copy branch name">
                        Copy branch name
                    </MenuItem>
                )}
                {link && (
                    <MenuItem id="github" icon={<Github size={14} />} textValue="Open branch on GitHub">
                        Open branch on GitHub
                    </MenuItem>
                )}
            </Menu>
        </PopoverScroll>
    );
}

/** The branch the place has checked out. A press opens its menu. */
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
    const branch = head.kind === 'branch' ? head.name : undefined;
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
    // An unborn HEAD in the folder's own checkout has nothing to offer: its row only says so.
    const hasMenu = place.workspace !== undefined || canSwitch || branch !== undefined;

    return (
        <SummaryRow
            icon={<Version />}
            detail={<PathText className={styles.path} path={name} emphasizeName={false} />}
            pressLabel={`Branch ${name}${place.workspace ? ', worktree' : ''}`}
            pressRef={pressRef}
            menu={
                hasMenu
                    ? {
                          label: `More for branch ${name}`,
                          opensOnPress: true,
                          render: controls => (
                              <BranchMenu
                                  git={git}
                                  branch={branch}
                                  canSwitch={canSwitch}
                                  controls={controls}
                                  onSwitch={() => {
                                      previewGeneration.current++;
                                      setPickerSession({});
                                  }}
                              />
                          ),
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
            Branch
        </SummaryRow>
    );
}

/** The folder the chat works in and where it is: its name, and its path cut at its start. A press opens the menu of a path (`PathMenu`), the same as elsewhere. */
export function FolderRow({ git, pending }: { git: SummaryGit; pending: boolean }) {
    const project = useProjectState();
    const transport = useOptionalPlaceTransport();
    const home = homeFolder.forTransport(transport);
    const { place } = git;
    // A worktree that is not made yet has no path to show: the folder is what the chat stands in until its first turn.
    const path = pending ? place.folder.path : placePath(place);
    const target = placeTarget(project.id, place, '', 'directory');

    return (
        <SummaryRow
            icon={place.workspace && !pending ? <WorktreeFolder /> : <Folder />}
            detail={<PathText className={styles.path} path={tildePath(path, home)} emphasizeName={false} />}
            pressLabel={`Folder ${git.folderName}, ${tildePath(path, home)}`}
            menu={
                pending
                    ? undefined
                    : {
                          label: `More for folder ${git.folderName}`,
                          opensOnPress: true,
                          render: controls => (
                              <PathMenu target={target} onClose={controls.done} label="Folder actions" />
                          ),
                      }
            }
        >
            {git.folderName}
        </SummaryRow>
    );
}
