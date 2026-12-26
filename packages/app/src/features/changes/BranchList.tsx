import { Button } from '@clowdy/components/Button';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { listBoxItemDataShow, Menu, MenuItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { Copy, Globe, More, Plus, Trash } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { type KeyboardEvent, type MouseEvent, useEffect, useMemo, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { homeFolder } from '../../shared/homeFolder';
import { PickerList } from '../../shared/PickerPopover';
import { openEffects } from '../openWith';
import styles from './BranchPicker.module.css';
import { branchOptions, UNAVAILABLE_BRANCH_GROUP } from './branchChoices';
import { SwitchReasons } from './SwitchReasons';

import type { BranchPickerRepository } from './BranchPicker';
import type { BranchSwitch } from './BranchSwitch';

/**
 * The list of the popover: the branches in their groups with a filter, and the row that opens the form of a new one. A press on a branch switches to it, with a spinner on its row, and the
 * popover shuts when that was made. A tree with changes holds the switch back until the person chooses what happens to them (`DirtyChoiceForm`).
 */
export function BranchList({
    model,
    current,
    repository,
    onSwitched,
    onCreate,
    onChooseBase,
    onDelete,
    canSwitch = true,
    canCreate = true,
    canDeleteLocal = true,
    localOnly = false,
}: {
    canSwitch?: boolean;
    canCreate?: boolean;
    canDeleteLocal?: boolean;
    localOnly?: boolean;
    model: BranchSwitch;
    current: string | undefined;
    repository?: BranchPickerRepository;
    onSwitched: () => void;
    onCreate: () => void;
    onChooseBase?: () => void;
    onDelete: (branch: string, remote: boolean) => void;
}) {
    const transport = useOptionalPlaceTransport();
    const home = homeFolder.forTransport(transport);
    const { listing } = model;
    const options = useMemo(() => (listing ? branchOptions(listing, home) : []), [listing, home]);
    const [showUnavailable, setShowUnavailable] = useState(false);
    const [query, setQuery] = useState('');
    const hasUnavailable = options.some(option => option.group === UNAVAILABLE_BRANCH_GROUP);
    const visibleOptions = useMemo(
        () =>
            showUnavailable || query.trim()
                ? options
                : options.filter(option => option.group !== UNAVAILABLE_BRANCH_GROUP),
        [options, query, showUnavailable]
    );
    // The branch being switched to spins at its row's end; the current branch keeps its check until the switch is made.
    const { running } = model;
    const contextMenu = useContextMenu();
    const [menuBranch, setMenuBranch] = useState<string>();
    const local = listing?.local.find(branch => branch.name === menuBranch);
    const remote = !local && listing?.remote.find(branch => branch.name === menuBranch);
    const { close, isOpen: menuOpen, openAt } = contextMenu;
    useEffect(() => () => close(), [close, model]);

    const rowsShown = useMemo(
        () =>
            visibleOptions.map(option => {
                const isMenuOpen = menuOpen && menuBranch === option.id;
                const action = (
                    <RowControls
                        key={option.id}
                        data-show={isMenuOpen ? undefined : listBoxItemDataShow.itemHover}
                        data-menu-open={isMenuOpen ? '' : undefined}
                    >
                        <RowActionButton
                            icon={<More />}
                            label={m.desktop_workspace_branch_actions()}
                            tooltip={null}
                            excludeFromTabOrder
                            onPress={event => {
                                const anchor = (event.target as Element).closest('button') ?? (event.target as Element);
                                const rect = anchor.getBoundingClientRect();
                                setMenuBranch(option.id);
                                openAt(rect.left, rect.bottom);
                            }}
                        />
                    </RowControls>
                );
                return {
                    ...option,
                    action,
                    actionReplacesCurrent: true,
                    ...(running === option.id && {
                        trailing: (
                            <>
                                {option.trailing}
                                <Spinner size="xs" aria-label={m.desktop_switching_branch({ name: option.label })} />
                            </>
                        ),
                    }),
                };
            }),
        [visibleOptions, running, menuOpen, menuBranch, openAt]
    );

    const selectMenuBranch = (row: Element | null) => {
        const name = row?.getAttribute('data-key');
        if (!name || !options.some(option => option.id === name)) return false;

        setMenuBranch(name);
        return true;
    };

    const openMenu = (event: MouseEvent) => {
        if (selectMenuBranch((event.target as Element).closest('[role="option"][data-key]')))
            contextMenu.areaProps.onContextMenu(event);
    };

    const openMenuFromKey = (event: KeyboardEvent) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;

        const target = event.target as Element;
        const activeId = target.getAttribute('aria-activedescendant');
        const active = activeId ? document.getElementById(activeId) : target;
        const row = active?.closest('[role="option"][data-key]') ?? null;

        if (!row || !event.currentTarget.contains(row) || !selectMenuBranch(row)) return;

        event.preventDefault();
        event.stopPropagation();
        const rect = row.getBoundingClientRect();
        contextMenu.openAt(rect.left, rect.bottom);
    };

    const deleteDisabled =
        !canDeleteLocal ||
        (localOnly && (!local || local.name === current)) ||
        model.busy ||
        menuBranch === listing?.defaultBranch ||
        local?.heldBy !== undefined;

    const deleteBranch = () => {
        if (!menuBranch || (!local && !remote) || deleteDisabled) return;
        close();
        onDelete(menuBranch, Boolean(remote));
    };

    const copyBranchName = () => {
        const branch = options.find(option => option.id === menuBranch);
        if (!branch) return;
        close();
        copyWithFeedback(branch.label, () => toast.success({ message: m.desktop_workspace_branch_name_copied() }));
    };

    const openRepository = () => {
        if (!repository) return;
        close();
        onSwitched();
        openEffects.openUrl(repository.url);
    };

    const pick = async (name: string) => {
        if (!canSwitch) return;
        const outcome = await model.switchTo(name);

        if (outcome.ok && outcome.result.warning === undefined) onSwitched();
        // A hook's complaint is read before the popover goes: the list is read again so it is true.
        else if (outcome.ok) void model.load();
    };

    return (
        <div className={styles.body} onContextMenu={openMenu} onKeyDown={openMenuFromKey}>
            {listing || model.loading ? (
                <PickerList
                    options={rowsShown}
                    selectedIds={current === undefined ? [] : [current]}
                    highlightSelected
                    aria-label={m.desktop_workspace_branches()}
                    placeholder={m.desktop_workspace_filter_branches()}
                    loading={model.loading}
                    onQueryChange={setQuery}
                    onPick={name => void pick(name)}
                />
            ) : (
                <div className={styles.status} role="status">
                    <Text variant="xs" color="secondary">
                        {m.desktop_git_branches_empty()}
                    </Text>
                </div>
            )}
            {hasUnavailable && !showUnavailable && !query.trim() && (
                <Button
                    variant="inline"
                    color="secondary"
                    fullWidth
                    className={styles.reveal}
                    contentClassName={styles.revealContent}
                    onPress={() => setShowUnavailable(true)}
                >
                    <ChevronDown aria-hidden="true" />
                    {m.desktop_git_show_unavailable_branches()}
                </Button>
            )}
            <SwitchReasons model={model} showRunning={false} />
            <Separator spacing={0} />
            <div className={styles.footer}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    fullWidth={!onChooseBase}
                    truncate
                    className={styles.action}
                    contentClassName={styles.actionContent}
                    isDisabled={!listing || !canCreate}
                    onPress={onCreate}
                >
                    <Plus aria-hidden="true" />
                    {m.desktop_git_new_branch()}
                </Button>
                {onChooseBase && (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        truncate
                        isDisabled={model.busy}
                        onPress={onChooseBase}
                    >
                        {m.desktop_git_change_base()}
                    </Button>
                )}
            </div>
            {contextMenu.isOpen && (local || remote) && (
                <Popover
                    {...contextMenu.popoverProps}
                    placement="bottom start"
                    spacing="xs"
                    data-branch-context-menu=""
                >
                    <Menu
                        aria-label={m.desktop_workspace_branch_actions()}
                        size="sm"
                        onAction={key => {
                            if (key === 'copy') copyBranchName();
                            else if (key === 'open-repo') openRepository();
                            else if (key === 'delete') deleteBranch();
                        }}
                    >
                        <MenuItem
                            id="copy"
                            icon={<Copy aria-hidden="true" />}
                            text={m.desktop_workspace_copy_branch_name()}
                        />
                        {repository && (
                            <MenuItem
                                id="open-repo"
                                icon={
                                    repository.provider === 'GitHub' ? (
                                        <Github size={14} aria-hidden="true" />
                                    ) : repository.provider === 'GitLab' ? (
                                        <Gitlab size={14} aria-hidden="true" />
                                    ) : (
                                        <Globe size={14} aria-hidden="true" />
                                    )
                                }
                                text={
                                    repository.provider
                                        ? m.desktop_git_open_on_provider({ provider: repository.provider })
                                        : m.desktop_connections_open_repository_in_browser()
                                }
                            />
                        )}
                        <MenuItem
                            id="delete"
                            icon={<Trash aria-hidden="true" />}
                            text={m.desktop_git_delete_branch()}
                            isDanger
                            isDisabled={deleteDisabled}
                        />
                    </Menu>
                </Popover>
            )}
        </div>
    );
}
