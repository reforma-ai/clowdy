import { Chip } from '@clowdy/components/Chip';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuItem } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import { Copy, Folder, NewChat, Version, WorktreeFolder } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { useCallback, useRef, useState } from 'react';

import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openNewChatIn } from '../agents/openNewChat';
import { BranchPicker } from '../changes/BranchPicker';
import { branchLink, openEffects, PathMenu, placeTarget, useFolderGit } from '../openWith';
import { ExtraMenuSection } from '../openWith/OpenWithMenu';
import { placePath } from '../sidePanel/currentPlace';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, type SummaryMenuControls, SummaryNote, SummaryRow } from './SummaryRow';
import { type SummaryWords, stateNote } from './summaryNotes';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { ReactNode } from 'react';

const WORDS: SummaryWords = {
    pending: 'Worktree not made yet',
    reading: 'Reading the branch',
    unreadable: "Couldn't read the branch",
};

/** What the branch row says of the HEAD: the branch's name, or where a detached or unborn HEAD stands. */
function headName(head: Extract<ReturnType<typeof summaryGitState>, { kind: 'repository' }>['status']['head']): string {
    if (head.kind === 'branch') return head.name;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : `${head.name}, no commits yet`;
}

/**
 * The menu of the branch row, in the names of the worktree chip under the message box and of the worktree list: for a worktree a new chat in it, the branch's name to copy, its page on
 * GitHub and, under a separator, Remove worktree… (which asks first, as it does elsewhere); for the folder's own checkout Switch branch…, then the same two. It reads the folder's git, for the
 * GitHub link, once it is open (a popover builds its content then).
 */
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
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const { place } = git;
    const { workspace } = place;
    const folderGit = useFolderGit(project.id, place.folder.id, workspace);
    const link = branch ? branchLink(folderGit, branch) : undefined;
    // Remove worktree…, as the chip under the message box has it: it asks first, and only a worktree that was made can be removed.
    const extras =
        workspace?.ready === true
            ? worktreeMenuExtras({
                  root,
                  projectId: project.id,
                  folderId: place.folder.id,
                  path: workspace.path,
                  workspaceId: workspace.id,
                  previewLabel: branch,
              })
            : [];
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
        else extras.find(extra => extra.id === key)?.run();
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
                <ExtraMenuSection extra={extras} />
            </Menu>
        </PopoverScroll>
    );
}

/** The branch the place has checked out, with the Worktree badge when the chat works in a worktree. A press opens its menu. */
function BranchRow({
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
    // The folder's own checkout can be switched to another branch; a worktree has its own branch, which is its reason to exist.
    const canSwitch = place.workspace === undefined && head.kind !== 'unborn';
    const pressRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const [picking, setPicking] = useState(false);
    // Stable, as the picker reads its branches again whenever it is handed another function.
    const closePicker = useCallback(() => setPicking(false), []);
    // An unborn HEAD in the folder's own checkout has nothing to offer: its row only says so.
    const hasMenu = place.workspace !== undefined || canSwitch || branch !== undefined;

    return (
        <SummaryRow
            icon={<Version />}
            detail={
                place.workspace && (
                    <Chip size="xs" icon={<WorktreeFolder />}>
                        Worktree
                    </Chip>
                )
            }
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
                                  onSwitch={() => setPicking(true)}
                              />
                          ),
                      }
                    : undefined
            }
            after={
                picking &&
                git.facts && (
                    <Popover
                        triggerRef={pressRef}
                        isOpen={picking}
                        onOpenChange={setPicking}
                        placement="bottom start"
                        spacing="xs"
                        width={288}
                    >
                        <BranchPicker facts={git.facts} label={name} embeddedClose={closePicker} />
                    </Popover>
                )
            }
        >
            <span title={name}>{name}</span>
        </SummaryRow>
    );
}

/** The folder the chat works in and where it is: its name, and its path cut at its start. A press opens the menu of a path (`PathMenu`), the same as elsewhere. */
function FolderRow({ git, pending }: { git: SummaryGit; pending: boolean }) {
    const project = useProjectState();
    const { place } = git;
    // A worktree that is not made yet has no path to show: the folder is what the chat stands in until its first turn.
    const path = pending ? place.folder.path : placePath(place);
    const target = placeTarget(project.id, place, '', 'directory');

    return (
        <SummaryRow
            icon={place.workspace && !pending ? <WorktreeFolder /> : <Folder />}
            pressLabel={`Folder ${git.folderName}, ${tildePath(path, homeFolder.path)}`}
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
            <span className={styles.where}>
                <span className={styles.folder} title={git.folderName}>
                    {git.folderName}
                </span>
                <PathText className={styles.path} path={tildePath(path, homeFolder.path)} emphasizeName={false} />
            </span>
        </SummaryRow>
    );
}

/**
 * Where the chat works: the folder with its path (home as `~`) and the branch with a Worktree badge when the chat works in a worktree of the folder. A press on the folder opens
 * the menu of its path, and a press on the branch the menu of the branch (a worktree: a new chat in it, the branch to copy or to open on GitHub, Remove worktree…; the folder's own checkout:
 * Switch branch…). The right click on either opens the same menu. How far the branch is from its base is said by the changes, in the rail's words.
 */
export function SummaryEnvironment({ git }: { git: SummaryGit }) {
    const state = summaryGitState(git);
    let branch: ReactNode;

    if (state.kind === 'pending') {
        branch = <SummaryNote icon={<WorktreeFolder />}>{WORDS.pending}</SummaryNote>;
    } else if (state.kind === 'repository') {
        branch = <BranchRow git={git} status={state.status} />;
    } else {
        branch = stateNote(git, WORDS);
    }

    return (
        <SummaryGroup title="Environment">
            <FolderRow git={git} pending={state.kind === 'pending'} />
            {branch}
        </SummaryGroup>
    );
}
