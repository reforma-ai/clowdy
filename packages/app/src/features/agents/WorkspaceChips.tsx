import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/8';
import { GitFolder, Settings, WorktreeFolder } from '@clowdy/icons/14';
import { capitalize } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { OverlayTriggerStateContext, PopoverContext, type PressEvent } from 'react-aria-components';

import { isInPickerPopover, type PickerOption } from '../../shared/PickerPopover';
import { BranchPickerWithCreate } from './BranchPickerWithCreate';
import { ChipTrigger } from './ChipTrigger';
import { MainBranchPicker } from './MainBranchPicker';
import { type MainBranchBlock } from './mainBranch';
import { PlaceTooltip } from './PlaceTooltip';
import styles from './WorkspaceChips.module.css';
import {
    chatsUsing,
    pickableWorktrees,
    type Repository,
    repositoryOf,
    samePath,
    worktreeLabel,
} from './workspaceChoice';
import { worktreeKey as sidebarWorktreeKey, type WorktreeCard, worktreeRank } from './worktreeCards';

import type {
    Chat,
    ChatId,
    ChatWorkspace,
    ChatWorkspaceChoice,
    FolderId,
    GitHead,
    GitWorktree,
    ProjectFolder,
    WorktreeStart,
} from '@clowdy/protocol';
import type { BranchSwitch } from '../changes/BranchSwitch';
import type { BranchListing } from '../changes/branchChoices';
import type { FolderRepository } from './useFolderRepository';

/** A chosen worktree remains visible while its repository data is unavailable. */
function WorkspaceLabel({ worktree, branch, name }: { worktree: string; branch?: string; name?: string }) {
    const detail = [name, branch && branchWords(branch, false)].filter(Boolean).join(', ');
    return (
        <Tooltip content={<PlaceTooltip path={worktree} worktree branch={branch} />}>
            <div
                role="img"
                className={styles.label}
                aria-label={
                    detail
                        ? m.desktop_where_it_runs_worktree_detail({ detail })
                        : m.desktop_conversation_where_it_runs_worktree()
                }
            >
                <WorktreeFolder aria-hidden="true" />
                <Text truncate>{name ?? branch ?? m.desktop_conversation_worktree()}</Text>
            </div>
        </Tooltip>
    );
}

/** What a screen reader says of what is checked out: a branch, or on a detached HEAD the commit it is at. */
const branchWords = (name: string, detached: boolean) =>
    detached ? m.desktop_detached_at_name({ name }) : m.desktop_branch_name({ name });

/** Why a folder offers no worktrees when git could not be asked: the daemon's reason when it gave one. Nothing for an answer that is on its way or a folder that is no repository. */
function whyUnread(repository: FolderRepository): string | undefined {
    return repository.status === 'failed'
        ? repository.reason
            ? capitalize(repository.reason)
            : "Couldn't read the folder's git"
        : undefined;
}

/** Number of chats using a worktree. */
function usersLine(chats: readonly Chat[]): string {
    if (chats.length === 0) return m.desktop_conversation_worktree();

    return m.desktop_settings_worktree_chat_count({ count: chats.length });
}

/**
 * The refs a new worktree may start from, as a list of the folder's branches in two groups, `Local` and `Remote` (one list with no headings when the folder has only the one kind), the
 * default one marked. On a detached HEAD the default is the commit, which is no branch of the list, and is listed first.
 */
function baseOptions(git: Repository, defaultBase: string | undefined): PickerOption[] {
    const options: (PickerOption & { remote: boolean })[] = git.branches.map(branch => ({
        id: branch.name,
        label: branch.name,
        description: branch.name === defaultBase ? m.desktop_conversation_default() : undefined,
        remote: branch.remote,
    }));

    if (defaultBase !== undefined && !options.some(option => option.id === defaultBase))
        options.unshift({
            id: defaultBase,
            label: defaultBase,
            description: m.desktop_conversation_default(),
            remote: false,
        });

    const local = options.filter(option => !option.remote);
    const remote = options.filter(option => option.remote);

    return local.length > 0 && remote.length > 0
        ? [...local, ...remote].map(({ remote: isRemote, ...option }) => ({
              ...option,
              group: isRemote ? m.desktop_conversation_remote() : m.desktop_conversation_local(),
          }))
        : options.map(({ remote: _remote, ...option }) => option);
}

/** The key of the row of a worktree in the menu: its path, which no other row's key is. */
const worktreeKey = (path: string) => `worktree:${path}`;

/** The key of the row that opens folder settings: it is no place to choose, so it is in a section of its own that selects nothing. */
const MANAGE_KEY = 'manage';

/**
 * What the pill needs to pick the branch of the folder's own checkout (`useMainBranch` has it): the folder's branches read when the list opens, what stands in the way of a switch (from what the
 * window knows, `block`; from the daemon when it refused at send, `refusal`), and the switch that is running while the daemon makes the chat.
 */
export interface MainBranchControls {
    model?: BranchSwitch;
    head?: GitHead;
    listing: BranchListing | undefined;
    loading: boolean;
    listFailure: string | undefined;
    /** What the window knows is in the way: the tree has changes, chats work in the folder. Every branch but the folder's own is off while it holds. */
    block: MainBranchBlock | undefined;
    /** What the daemon answered at the last send, for the branch that is chosen. */
    refusal: MainBranchBlock | undefined;
    /** The branch the daemon is switching to while it makes the chat. */
    running: string | undefined;
    /** The list is opening: read the branches and the tree again. */
    onOpen: () => void;
}

interface FolderChoices {
    folders: readonly ProjectFolder[];
    selectedFolderId: FolderId;
    missing: ReadonlySet<FolderId>;
    worktreeName: (path: string, aliases: readonly string[]) => string | undefined;
}

interface WorkspaceChipProps extends FolderChoices {
    worktreeStart: WorktreeStart;
    restoreRef: (element: HTMLButtonElement | HTMLAnchorElement | null) => void;
    /** The repository the folder is. */
    git: Repository;
    folderHead?: { branch?: string; detached?: boolean };
    workspaceHead?: { branch?: string; detached?: boolean; gone?: boolean };
    loading?: boolean;
    /** What the chat is sent with: `undefined` for the folder's own checkout. */
    choice: ChatWorkspaceChoice | undefined;
    workspaceRow?: ChatWorkspace;
    chats: ReadonlyMap<ChatId, Chat>;
    worktreeOrder: readonly string[];
    sidebarCards: readonly WorktreeCard[];
    sidebarGrouped: boolean;
    draftWorktrees: readonly string[];
    showUnusedWorktrees: boolean;
    /** The branch of the folder's own checkout: without it the row only says which branch the folder is on. */
    main?: MainBranchControls;
    onChoose: (choice: ChatWorkspaceChoice | null) => void;
    onManage: () => void;
    onOpen: () => void;
    /** The first message has already chosen the place: the pill stays and does not open. */
    disabled?: boolean;
    /** Why the pill is off, shown while `disabled`. */
    disabledReason?: string;
}

/**
 * The one control of the new chat's place: a pill that says where the chat will work and opens a menu to change it. Closed it says the branch alone for the folder's own
 * checkout (`Switch to <branch>` when the person picked another branch than the one the folder is on: the daemon switches the checkout when the chat is made, and the pill turns to the warning
 * colour while something is in the way), `Worktree` and `from <base>` for a worktree to be made, and `Worktree` and the branch for one that exists. The menu has `Main worktree` (the folder itself;
 * the branch at the row's end is a chip of its own, pressed, or with the right arrow on the row, it opens the list of the folder's branches at the menu's side, the way the new worktree's base does:
 * it follows the Changes branch picker and checks the folder's current branch),
 * `New worktree` (pressing the row chooses it; the base at its end is a chip of its own whose press, or the right arrow on the row, opens the searchable list of the folder's branches to start from, in
 * the groups Local and Remote, at the menu's side, with the menu staying open under it). Existing worktrees follow as rows with their branch and chat count. The rows have an icon each and no
 * check: the row that is on is the one the menu highlights. `Worktree settings…` ends the menu behind a separator: it shuts the menu and opens the settings of this folder (`onManage`), and chooses
 * nothing. The list of branches is drawn inside the menu's popover, as its child, so that focus moving into it does not shut the menu; picking a branch chooses a new worktree from it and shuts both.
 */
const WorkspaceChip = observer(function WorkspaceChip({
    git,
    worktreeStart,
    folderHead,
    workspaceHead,
    loading = false,
    choice,
    workspaceRow,
    chats,
    worktreeOrder,
    sidebarCards,
    worktreeName,
    sidebarGrouped,
    draftWorktrees,
    showUnusedWorktrees,
    main,
    onChoose,
    onManage,
    onOpen,
    folders,
    selectedFolderId,
    missing,
    restoreRef,
    disabled = false,
    disabledReason,
}: WorkspaceChipProps) {
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    // The row of a new worktree while the list of its base branches is open beside the menu.
    const [listAnchor, setListAnchor] = useState<HTMLElement | null>(null);
    // The row of the main worktree while the list of its branches is open beside the menu.
    const [branchAnchor, setBranchAnchor] = useState<HTMLElement | null>(null);
    // A pick can give the pill a tooltip or take it away, which draws it again as another element (`Button` wraps itself in a tooltip only when it has one), and the menu hands focus back to the
    // element it opened from, which has gone with the old pill: the pill that is there now takes it, as the keyboard's person left it.
    const pill = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const wasOpen = useRef(false);

    useEffect(() => {
        if (!disabled) return;

        setIsMenuOpen(false);
        setListAnchor(null);
        setBranchAnchor(null);
    }, [disabled]);

    useEffect(() => {
        if (isMenuOpen) {
            wasOpen.current = true;

            return;
        }

        if (!wasOpen.current) return;

        wasOpen.current = false;

        const frame = requestAnimationFrame(() => {
            if (document.activeElement === document.body) pill.current?.focus();
        });

        return () => cancelAnimationFrame(frame);
    }, [isMenuOpen]);

    const worktrees = pickableWorktrees(git);
    // Match the sidebar: visible cards first, then the saved card order, with Git order as the fallback.
    const rank = new Map(worktreeOrder.map((key, index) => [key, index]));
    const cardOf = (worktree: { path: string }) => {
        const key = sidebarWorktreeKey(selectedFolderId, worktree.path);
        return sidebarCards.find(
            card =>
                card.folder.id === selectedFolderId &&
                (samePath(card.path, worktree.path) || card.orderAliases?.includes(key))
        );
    };
    const nameOf = (worktree: { path: string }) => {
        const card = cardOf(worktree);
        return worktreeName(card?.path ?? worktree.path, card?.orderAliases ?? []);
    };
    const visible = (worktree: GitWorktree) =>
        sidebarGrouped &&
        (showUnusedWorktrees ||
            (cardOf(worktree)?.roots.length ?? 0) > 0 ||
            draftWorktrees.some(path => samePath(path, worktree.path)));
    const rankOf = (worktree: GitWorktree) => {
        const card = cardOf(worktree);
        return card
            ? worktreeRank(card, rank)
            : (rank.get(sidebarWorktreeKey(selectedFolderId, worktree.path)) ?? Infinity);
    };
    const orderedWorktrees = [...worktrees].sort(
        (a, b) => Number(visible(b)) - Number(visible(a)) || rankOf(a) - rankOf(b)
    );
    const worktreeItem = (worktree: GitWorktree) => {
        const branch = worktreeLabel(worktree);
        const name = nameOf(worktree);
        const named = Boolean(name && name !== branch);
        const users = chatsUsing(chats.values(), worktree.path);
        return (
            <MenuItem
                key={worktree.path}
                id={worktreeKey(worktree.path)}
                shouldCloseOnSelect
                stacked
                data-align="center"
                data-worktree=""
                icon={<WorktreeFolder aria-hidden="true" />}
                text={name ?? branch}
                description={named ? branch : usersLine(users)}
                endAffix={
                    named && users.length > 0 ? (
                        <Text color="secondary" truncate>
                            {m.desktop_workspace_chat_count({ count: users.length })}
                        </Text>
                    ) : undefined
                }
            />
        );
    };
    const known =
        choice?.mode === 'existing'
            ? (worktrees.find(worktree => samePath(worktree.path, choice.path)) ??
              workspaceRow ??
              sidebarCards.find(card => card.folder.id === selectedFolderId && samePath(card.path, choice.path)))
            : undefined;
    const chosen =
        known && workspaceHead?.branch && !workspaceHead.gone
            ? {
                  ...known,
                  branch: workspaceHead.detached ? undefined : workspaceHead.branch,
                  head: workspaceHead.detached ? workspaceHead.branch : undefined,
              }
            : known;
    const branch = folderHead?.branch ?? git.branch;
    const detached = folderHead?.detached ?? git.detached;
    const defaultBase = worktreeStart === 'checkout' && !detached ? (branch ?? git.defaultBranch) : git.defaultBranch;
    const base = choice?.mode === 'new' ? (choice.base ?? defaultBase) : defaultBase;
    const chosenName = choice?.mode === 'existing' ? nameOf(chosen ?? { path: choice.path }) : undefined;
    const chosenRef = chosen ? worktreeLabel(chosen) : undefined;
    const canMakeOne = loading || defaultBase !== undefined;
    const selected = choice?.mode === 'new' ? 'new' : chosen ? worktreeKey(chosen.path) : 'checkout';
    // The base at the end of the row is pressed, and so is the row under it: react-aria's row takes the release of a press that began on the base as its own and acts. The row's
    // action then leaves the choice alone, since the press was the base's, which opens the list itself.
    const baseHeld = useRef(false);
    // The same for the branch at the end of the main worktree's row.
    const branchHeld = useRef(false);
    const rowOf = (from: Element | null) => from?.closest<HTMLElement>('[role^="menuitem"]') ?? null;
    const openList = (from: Element | null) => {
        setBranchAnchor(null);
        setListAnchor(rowOf(from));
        main?.onOpen();
    };
    const openBranches = (from: Element | null) => {
        setListAnchor(null);
        setBranchAnchor(rowOf(from));
        main?.onOpen();
    };
    // The right arrow on the row of a new worktree opens the list its base is picked from, and on the row of the main worktree the list of its branches, as the button at the row's end does for the pointer.
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowRight') return;

        const target = event.target as HTMLElement;

        if (canMakeOne && target.closest('[data-new-worktree]')) {
            event.preventDefault();
            openList(target);
        } else if (main && canMakeOne && target.closest('[data-main-worktree]')) {
            event.preventDefault();
            openBranches(target);
        }
    };
    // What the pill says of the folder's own checkout: the branch it is on, or the one the person picked to switch it to.
    const picked = choice?.mode === 'main' ? choice.branch : undefined;
    const shown = picked ?? branch;
    const why = main?.refusal ?? main?.block;
    const whyWords = why && (why.hint ? `${why.message} (${why.hint})` : why.message);
    // The selected worktree path remains available even while its listing is refreshing.
    const path =
        choice?.mode === 'existing' ? choice.path : folders.find(folder => folder.id === selectedFolderId)?.path;
    const placeTooltip = path
        ? (worktree: boolean, note?: string, detached?: boolean, branch?: string) => (
              <PlaceTooltip path={path} worktree={worktree} note={note} detached={detached} branch={branch} />
          )
        : undefined;
    const trigger =
        choice?.mode === 'new'
            ? {
                  get label() {
                      return m.desktop_conversation_worktree();
                  },
                  trail: base === undefined ? undefined : m.desktop_from_base({ base }),
                  tooltip: base === undefined ? undefined : m.desktop_from_base({ base }),
                  ariaLabel: m.desktop_where_it_runs_new_worktree_detail({
                      detail: base === undefined ? '' : ` ${m.desktop_from_base({ base })}`,
                  }),
              }
            : choice?.mode === 'existing'
              ? {
                    label: chosenName ?? chosenRef ?? m.desktop_conversation_worktree(),
                    ariaLabel:
                        chosen || chosenName
                            ? m.desktop_where_it_runs_worktree_detail({
                                  detail: [chosenName, chosen?.branch ? branchWords(chosen.branch, false) : chosenRef]
                                      .filter(Boolean)
                                      .join(', '),
                              })
                            : m.desktop_conversation_where_it_runs_worktree(),
                    tooltip: placeTooltip?.(
                        true,
                        undefined,
                        Boolean(chosen && 'head' in chosen && chosen.head && !chosen.branch),
                        chosenName
                            ? (chosen?.branch ?? (chosen && 'head' in chosen ? chosen.head : undefined))
                            : undefined
                    ),
                }
              : picked !== undefined
                ? {
                      lead: main?.running === picked ? m.desktop_switching_to() : m.desktop_switch_to(),
                      label: picked,
                      ariaLabel:
                          main?.running === picked
                              ? m.desktop_where_main_worktree_switching({
                                    branch: picked,
                                    detail: whyWords ? `, ${whyWords}` : '',
                                })
                              : m.desktop_where_main_worktree_switch({
                                    branch: picked,
                                    detail: whyWords ? `, ${whyWords}` : '',
                                }),
                      tooltip: placeTooltip?.(
                          false,
                          whyWords ??
                              m.desktop_the_main_worktree_changes_to_branch_when_the_chat_starts({ branch: picked })
                      ),
                      missing: why !== undefined,
                  }
                : {
                      label: branch ?? (loading ? '' : m.desktop_conversation_main_worktree()),
                      ariaLabel: m.desktop_where_it_runs_main_worktree_detail({
                          detail: branch
                              ? `, ${branchWords(branch, folderHead?.detached ?? git.detached === true)}`
                              : '',
                      }),
                      tooltip: placeTooltip?.(false, undefined, folderHead?.detached ?? git.detached),
                  };

    return (
        <>
            <MenuTrigger
                isOpen={isMenuOpen && !disabled}
                onOpenChange={isOpen => {
                    if (disabled) return;

                    setIsMenuOpen(isOpen);
                    if (isOpen) onOpen();

                    // The lists are the menu's children: they go with it, and are not there when the menu comes back.
                    if (!isOpen) {
                        setListAnchor(null);
                        setBranchAnchor(null);
                    }
                }}
            >
                <ChipTrigger
                    ref={element => {
                        pill.current = element;
                        restoreRef(element);
                    }}
                    icon={
                        choice?.mode === 'new' || choice?.mode === 'existing' ? (
                            <WorktreeFolder aria-hidden="true" />
                        ) : (
                            <GitFolder aria-hidden="true" />
                        )
                    }
                    lead={'lead' in trigger ? trigger.lead : undefined}
                    label={trigger.label}
                    trail={'trail' in trigger ? trigger.trail : undefined}
                    aria-label={trigger.ariaLabel}
                    tooltip={'tooltip' in trigger ? trigger.tooltip : undefined}
                    missing={missing.has(selectedFolderId) || ('missing' in trigger && trigger.missing)}
                    isDisabled={disabled}
                    disabledReason={disabledReason}
                />
                <Popover
                    placement="bottom start"
                    spacing="xs"
                    width={400}
                    shouldCloseOnInteractOutside={element => !isInPickerPopover(element)}
                >
                    <PopoverScroll maxHeight={360}>
                        {/* The menu has no key handler of its own to give, so the arrow is read on the way up from the focused row; the box itself takes no room. */}
                        <div className={styles.keys} onKeyDown={onKeyDown}>
                            <Menu
                                aria-label={m.desktop_conversation_where_the_chat_works()}
                                size="sm"
                                selectionMode="single"
                                selectedKeys={[selected]}
                                disallowEmptySelection
                                onAction={key => {
                                    if (key === 'checkout') {
                                        // A press that was the branch's has its own answer, and leaves the menu as it is.
                                        if (branchHeld.current) {
                                            branchHeld.current = false;

                                            return;
                                        }

                                        onChoose(null);
                                        setIsMenuOpen(false);
                                    } else if (String(key).startsWith('worktree:')) {
                                        onChoose({ mode: 'existing', path: String(key).slice('worktree:'.length) });
                                        setIsMenuOpen(false);
                                    } else if (key === MANAGE_KEY) {
                                        setIsMenuOpen(false);
                                        requestAnimationFrame(() => {
                                            pill.current?.focus();
                                            onManage();
                                        });
                                    } else if (key === 'new') {
                                        // A press that was the base's has its own answer, and leaves the menu as it is.
                                        if (baseHeld.current) {
                                            baseHeld.current = false;

                                            return;
                                        }

                                        // Pressing the mode it is in keeps its base.
                                        if (choice?.mode !== 'new') onChoose({ mode: 'new' });

                                        setIsMenuOpen(false);
                                    }
                                }}
                            >
                                <MenuItem
                                    id="checkout"
                                    data-align="center"
                                    data-main-worktree=""
                                    // The row shuts the menu itself (`onAction`): a press on the branch inside it must not.
                                    shouldCloseOnSelect={false}
                                    stacked
                                    icon={<GitFolder aria-hidden="true" />}
                                    text={m.desktop_conversation_main_worktree()}
                                    description={m.desktop_conversation_use_the_space_folder()}
                                    endAffix={
                                        shown ? (
                                            main && canMakeOne ? (
                                                <RowButton
                                                    name={shown}
                                                    aria-label={`Branch: ${shown}`}
                                                    held={branchHeld}
                                                    onPress={event => openBranches(event.target as Element)}
                                                />
                                            ) : (
                                                <Text truncate color="secondary" className={styles.suffix}>
                                                    {shown}
                                                </Text>
                                            )
                                        ) : undefined
                                    }
                                />
                                <MenuItem
                                    id="new"
                                    data-align="center"
                                    data-new-worktree=""
                                    // The row shuts the menu itself (`onAction`): a press on the base inside it must not.
                                    shouldCloseOnSelect={false}
                                    icon={<WorktreeFolder aria-hidden="true" />}
                                    text={m.desktop_conversation_new_worktree()}
                                    stacked
                                    description={
                                        canMakeOne
                                            ? m.desktop_conversation_use_a_new_folder_and_branch()
                                            : m.desktop_conversation_the_repository_has_no_commit_yet()
                                    }
                                    isDisabled={!canMakeOne}
                                    endAffix={
                                        canMakeOne && base !== undefined ? (
                                            <RowButton
                                                name={m.desktop_worktree_from_branch({ branch: base })}
                                                aria-label={m.desktop_worktree_start_from_branch({ branch: base })}
                                                held={baseHeld}
                                                onPress={event => openList(event.target as Element)}
                                            />
                                        ) : undefined
                                    }
                                />
                                {orderedWorktrees.map(worktreeItem)}
                                {loading && (
                                    <MenuItem id="loading" text={m.desktop_worktree_available_loading()} isDisabled />
                                )}
                                <MenuSeparator />
                                <MenuSection
                                    aria-label={m.desktop_conversation_worktrees_of_the_space()}
                                    selectionMode="none"
                                >
                                    <MenuItem
                                        id={MANAGE_KEY}
                                        shouldCloseOnSelect
                                        icon={<Settings aria-hidden="true" />}
                                        text={m.desktop_worktree_settings_open()}
                                    />
                                </MenuSection>
                            </Menu>
                        </div>
                    </PopoverScroll>
                    {/* A child of the menu's popover, as a submenu is, so that focus moving into it is not the menu losing it; it opens at the menu's side. The contexts the menu's trigger
                        gives its popover are cleared, or the list would take the menu's anchor and close the menu with itself. */}
                    {branchAnchor && main && (
                        <PopoverContext.Provider value={null}>
                            <OverlayTriggerStateContext.Provider value={null}>
                                <MainBranchPicker
                                    model={main.model}
                                    head={main.head}
                                    anchor={branchAnchor}
                                    listing={main.listing}
                                    loading={main.loading}
                                    listFailure={main.listFailure}
                                    chosen={picked}
                                    block={main.block}
                                    refusal={main.refusal}
                                    onPick={name => {
                                        // The branch the folder is on is no change: nothing is sent, as when nothing was picked.
                                        onChoose(
                                            name === branch && !git.detached ? null : { mode: 'main', branch: name }
                                        );
                                        setIsMenuOpen(false);
                                    }}
                                    onClose={() => setBranchAnchor(null)}
                                />
                            </OverlayTriggerStateContext.Provider>
                        </PopoverContext.Provider>
                    )}
                    {listAnchor && (
                        <PopoverContext.Provider value={null}>
                            <OverlayTriggerStateContext.Provider value={null}>
                                <BranchPickerWithCreate
                                    model={main?.model}
                                    head={main?.head}
                                    anchor={listAnchor}
                                    placement="right top"
                                    options={baseOptions(git, defaultBase)}
                                    selectedIds={base === undefined ? [] : [base]}
                                    aria-label={m.desktop_conversation_branches()}
                                    placeholder={m.desktop_conversation_search_branches()}
                                    onPick={picked => {
                                        onChoose({ mode: 'new', base: picked });
                                        setIsMenuOpen(false);
                                    }}
                                    onClose={() => setListAnchor(null)}
                                />
                            </OverlayTriggerStateContext.Provider>
                        </PopoverContext.Provider>
                    )}
                </Popover>
            </MenuTrigger>
        </>
    );
});

/**
 * The branch at the end of a row of the menu (the base of a new worktree, the branch of the main worktree), a press target of its own: it opens the list of branches at the menu's side and leaves
 * the row unpressed. Keyboard users have the right arrow on the row.
 */
function RowButton({
    name,
    'aria-label': ariaLabel,
    held,
    onPress,
}: {
    name: string;
    'aria-label': string;
    held: { current: boolean };
    onPress: (event: PressEvent) => void;
}) {
    return (
        <Button
            size="xs"
            variant="filling"
            rounded
            className={styles.base}
            contentClassName={styles.baseContent}
            aria-label={ariaLabel}
            excludeFromTabOrder
            onPressStart={() => void (held.current = true)}
            onPressEnd={() => void (held.current = false)}
            onPress={onPress}
        >
            <Text truncate color="secondary">
                {name}
            </Text>
            <ChevronRight aria-hidden="true" />
        </Button>
    );
}

export interface WorkspaceChipsProps extends FolderChoices {
    worktreeStart: WorktreeStart;
    folderHead?: { branch?: string; detached?: boolean };
    workspaceHead?: { branch?: string; detached?: boolean; gone?: boolean };
    /** What the daemon says of the folder the new chat is for. */
    repository: FolderRepository;
    /** What the chat will be sent with, including an existing path while the listing is being refreshed. */
    choice: ChatWorkspaceChoice | undefined;
    /** The selected checkout from `workspace.open`, which can answer before the listing does. */
    workspaceRow?: ChatWorkspace;
    /** The project's chats, which the list of worktrees names the users of each by. */
    chats: ReadonlyMap<ChatId, Chat>;
    worktreeOrder: readonly string[];
    sidebarCards: readonly WorktreeCard[];
    sidebarGrouped: boolean;
    draftWorktrees: readonly string[];
    showUnusedWorktrees: boolean;
    /** The branch of the folder's own checkout (`useMainBranch`); without it the main worktree's row only says which branch the folder is on. */
    main?: MainBranchControls;
    onChoose: (choice: ChatWorkspaceChoice | null) => void;
    /** Opens the dialog of the project's worktrees, on this chat's folder; the menu's last row calls it. */
    onManage: () => void;
    onSetUpGit?: () => void;
    onOpen: () => void;
    /** The first message has already chosen the place: the pill stays and does not open. */
    disabled?: boolean;
    /** Why the pill is off, shown while `disabled`. */
    disabledReason?: string;
}

/**
 * Where the new chat works, after the folder, in the line under the message box: one pill (`WorkspaceChip`) that says the branch of the folder's own checkout (the default),
 * a new worktree and the ref it starts from, or an existing worktree and its branch, and opens the menu to change it. Only a folder that is a repository offers a worktree; a
 * folder with missing Git offers setup where available. Other failed reads show their reason on hover. The lists come from `useFolderRepository`.
 */
export const WorkspaceChips = observer(function WorkspaceChips({
    worktreeStart,
    folderHead,
    workspaceHead,
    repository,
    choice,
    workspaceRow,
    chats,
    worktreeOrder,
    sidebarCards,
    worktreeName,
    sidebarGrouped,
    draftWorktrees,
    showUnusedWorktrees,
    main,
    onChoose,
    onManage,
    onSetUpGit,
    onOpen,
    disabled = false,
    disabledReason,
    folders,
    selectedFolderId,
    missing,
}: WorkspaceChipsProps) {
    const git = repositoryOf(repository);
    const loading = repository.status === 'loading';
    const trigger = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const restoreFocus = useRef(false);
    const restoreRef = (element: HTMLButtonElement | HTMLAnchorElement | null) => {
        if (!element && trigger.current === document.activeElement) restoreFocus.current = true;
        trigger.current = element;
        if (element && restoreFocus.current) {
            requestAnimationFrame(() => {
                if (document.activeElement === document.body) element.focus();
                restoreFocus.current = false;
            });
        }
    };

    if (git || loading || choice?.mode === 'new')
        return (
            <WorkspaceChip
                worktreeStart={worktreeStart}
                folderHead={folderHead}
                workspaceHead={workspaceHead}
                git={
                    git ?? {
                        isRepository: true,
                        branches: [],
                        worktrees: repository.status === 'loading' ? (repository.worktrees ?? []) : [],
                    }
                }
                loading={loading}
                folders={folders}
                selectedFolderId={selectedFolderId}
                missing={missing}
                restoreRef={restoreRef}
                choice={choice}
                workspaceRow={workspaceRow}
                chats={chats}
                worktreeOrder={worktreeOrder}
                sidebarCards={sidebarCards}
                worktreeName={worktreeName}
                sidebarGrouped={sidebarGrouped}
                draftWorktrees={draftWorktrees}
                showUnusedWorktrees={showUnusedWorktrees}
                main={main}
                onChoose={onChoose}
                onManage={onManage}
                onOpen={onOpen}
                disabled={disabled}
                disabledReason={disabledReason}
            />
        );

    if (repository.status === 'failed' && repository.gitNotInstalled) {
        return onSetUpGit ? (
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                rounded
                tooltip={m.desktop_source_control()}
                onPress={onSetUpGit}
            >
                {m.desktop_git_not_installed()}
            </Button>
        ) : (
            <Text color="secondary">{m.desktop_git_not_installed()}</Text>
        );
    }

    if (choice?.mode === 'existing') {
        const card = sidebarCards.find(card => card.folder.id === selectedFolderId && samePath(card.path, choice.path));
        const name = worktreeName(choice.path, card?.orderAliases ?? []);
        return <WorkspaceLabel worktree={choice.path} branch={workspaceRow?.branch} name={name} />;
    }

    const why = whyUnread(repository);

    if (folders.length > 1 && !why)
        return <span className={styles.label}>{m.desktop_conversation_not_a_repository()}</span>;

    if (!why) return null;

    return (
        // A dim pill that does not open: the reason is its tooltip.
        <Button
            size="sm"
            variant="transparent"
            color="secondary"
            rounded
            isDisabled
            disabledReason={why}
            tooltipPlacement="bottom"
            aria-label={m.desktop_conversation_where_it_runs_git_unavailable()}
        >
            {m.desktop_git_unavailable()}
        </Button>
    );
});
