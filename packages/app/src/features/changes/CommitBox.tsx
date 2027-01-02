import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { DiffStat, fileDiffStatLabel } from '@clowdy/components/DiffStat';
import { For } from '@clowdy/components/For';
import { GridList, GridListItem, Menu, MenuItem } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton, type SplitButtonProps } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import { AiStar, Archive, Refresh, Undo } from '@clowdy/icons/14';
import { commitMessageAgent, writesCommitMessages } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type MouseEvent, type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useAgents, useRootStore } from '../../stores';
import { PathMenu, placeTarget, refreshFolderGit } from '../openWith';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { saveStashChanges } from './BranchStash';
import { ChangeKindGlyph } from './ChangeKindGlyph';
import styles from './CommitBox.module.css';
import { commitDraftOf } from './CommitDraft';
import { commitLabel, commitTarget, isFetchFirst, SYNC_WORDS } from './changesActions';
import { abortMerge } from './conflictActions';
import { openDiscardDialog, openDiscardFilesDialog } from './DiscardDialog';
import { discardChanges, discardFiles } from './discardChanges';
import { discardableFiles } from './discardRules';
import { retryGitSync, showGitFailure } from './GitFailureDialog';
import { gitFactsOf } from './gitFacts';
import { binarySizeLabel } from './gitSummary';
import { useBranchStashes } from './useBranchSwitch';
import { useRemoteActions } from './useRemoteActions';

import type { GitChangedFile, GitStatusEntry } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { PressEvent } from 'react-aria-components';
import type { Place } from '../sidePanel/currentPlace';
import type { CommitDraft } from './CommitDraft';
import type { PlaceChanges } from './PlaceChanges';

type CommitFile = Pick<GitChangedFile, 'path' | 'kind' | 'additions' | 'deletions' | 'binary' | 'size'>;

function mergeChecklist(entries: readonly GitStatusEntry[], files: readonly GitChangedFile[]) {
    const diffs = new Map(files.map(file => [file.path, file]));
    const conflicts: CommitFile[] = [];
    const staged: CommitFile[] = [];

    for (const { path, staged: kind, unstaged } of entries) {
        if (unstaged === 'conflicted') {
            conflicts.push({ path, kind: 'conflicted' });
        } else if (kind !== undefined) {
            // The uncommitted diff counts worktree edits too. Only show counts for index-only changes.
            const diff = unstaged === undefined ? diffs.get(path) : undefined;
            staged.push({ ...diff, path, kind });
        }
    }

    return { conflicts, staged };
}

/** The same file row is used for selectable commits and for showing Git's merge index. */
export const CommitFileRow = observer(function CommitFileRow({
    file,
    draft,
    mergeGroup,
}: {
    file: CommitFile;
    draft: CommitDraft;
    mergeGroup?: 'conflicts' | 'staged';
}) {
    const countsId = useId();
    const { additions, deletions } = file;
    const counts = additions !== undefined && deletions !== undefined ? { additions, deletions } : undefined;
    const binaryLabel = !counts && file.binary && file.size !== undefined ? binarySizeLabel(file) : undefined;
    const countLabel = counts ? fileDiffStatLabel(counts.additions, counts.deletions) : binaryLabel;
    return (
        <GridListItem
            id={file.path}
            className={styles.fileRow}
            data-diff-row
            textValue={file.path}
            aria-label={countLabel ? `${file.path}, ${countLabel}` : undefined}
            isDisabled={draft.writing}
            // A press on a row selects it, and the row is in view already: the scroll is the diff's, to the file's card.
            scrollActive={false}
            icon={
                mergeGroup === undefined ? (
                    <Checkbox
                        size="sm"
                        color="contrast"
                        isSelected={draft.isTicked(file.path)}
                        isDisabled={draft.writing}
                        aria-label={file.path}
                        aria-describedby={countLabel ? countsId : undefined}
                        onChange={on => draft.setTicked(file.path, on)}
                    />
                ) : undefined
            }
            endAffix={
                counts && (counts.additions > 0 || counts.deletions > 0) ? (
                    <DiffStat added={counts.additions} removed={counts.deletions} />
                ) : binaryLabel ? (
                    <Text variant="xs" color="secondary">
                        {binaryLabel}
                    </Text>
                ) : undefined
            }
        >
            <Text slot="label" className={styles.fileName}>
                <ChangeKindGlyph kind={file.kind} />
                <PathText path={file.path} />
                {countLabel && (
                    <span id={countsId} className={styles.countDescription}>
                        {countLabel}
                    </span>
                )}
            </Text>
        </GridListItem>
    );
});

/**
 * The uncommitted files of a checklist whose changes may be discarded, by path: none while a commit is written or the branch is being changed, and none in the conflicts group. The checklist always
 * represents uncommitted files, regardless of the diff's scope or the checkboxes.
 */
function checklistDiscardable(draft: CommitDraft, mergeGroup?: 'conflicts' | 'staged') {
    const { model } = draft;

    return draft.writing || model.facts.switching || mergeGroup === 'conflicts'
        ? undefined
        : discardableFiles('uncommitted', model.uncommitted);
}

/** The files of `paths` that can be discarded, in the list's order, as the uncommitted list has them. */
function discardableOf(
    files: readonly CommitFile[],
    discardable: ReadonlyMap<string, GitChangedFile> | undefined,
    paths?: ReadonlySet<string>
): GitChangedFile[] {
    if (!discardable) return [];

    return files.flatMap(file => {
        const own = paths && !paths.has(file.path) ? undefined : discardable.get(file.path);

        return own ? [own] : [];
    });
}

/** The Control key on macOS: a Control-click there is a right-click, which must not change the selection before the menu opens. */
const isMacControl = (event: { ctrlKey: boolean; metaKey: boolean }) =>
    event.ctrlKey && !event.metaKey && typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);

/**
 * The checklist of the files a commit takes. A press on a row opens its diff. Cmd-click (Ctrl elsewhere) adds a row to the selection or takes it out, Shift-click and Shift and an arrow select a
 * range, Escape clears it; the selection is the list's own and not the ticks of the commit. A right-click on a row (or the menu key on it) opens the menu of its path (`PathMenu`: Open in Files,
 * the copies of the path, `Open in…`), with `Discard changes…` at its end for a file whose uncommitted changes can be discarded; on a row of a selection of several, the menu is `Discard N files…`
 * for the files of the selection that can be.
 */
const CommitFileList = observer(function CommitFileList({
    files,
    place,
    draft,
    mergeGroup,
}: {
    files: readonly CommitFile[];
    place: Place;
    draft: CommitDraft;
    mergeGroup?: 'conflicts' | 'staged';
}) {
    const { model } = draft;
    const transport = usePlaceTransport();
    const stashes = useBranchStashes(model.facts);
    const contextMenu = useContextMenu();
    const [menuPath, setMenuPath] = useState<string>();
    const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
    const { close } = contextMenu;
    const selectable = mergeGroup !== 'conflicts';
    const discardable = checklistDiscardable(draft, mergeGroup);
    const menuFile = menuPath ? files.find(file => file.path === menuPath) : undefined;
    const discardFile = menuFile && discardable?.get(menuFile.path);
    // The rows of the selection that are still listed: a file that went is no longer in it.
    const selection = files.filter(file => selected.has(file.path));
    const severalMenu = menuFile !== undefined && selection.length > 1 && selected.has(menuFile.path);
    const selectionDiscardable = severalMenu ? discardableOf(files, discardable, selected) : [];
    const allowStash = mergeGroup === undefined && !draft.writing && stashes.canSaveSelection;

    useEffect(() => () => close(), [close, model]);
    useEffect(() => {
        if (contextMenu.isOpen && !menuFile) close();
    }, [contextMenu.isOpen, menuFile, close]);
    // Files that went leave the selection, so one that comes back is not selected again.
    const names = files.map(file => file.path).join('\0');
    useEffect(() => {
        const present = new Set(names.split('\0'));
        setSelected(current =>
            [...current].every(path => present.has(path))
                ? current
                : new Set([...current].filter(path => present.has(path)))
        );
    }, [names]);

    const selectMenuFile = (row: Element | null) => {
        const path = row?.getAttribute('data-key');
        if (!path || !files.some(file => file.path === path)) return false;

        setMenuPath(path);
        // A row outside the selection becomes the selection; a row of it keeps it, and the menu is the selection's.
        if (selectable && !selected.has(path)) setSelected(new Set([path]));
        return true;
    };

    const openMenu = (event: MouseEvent) => {
        if (selectMenuFile((event.target as Element).closest('[role="row"][data-key]')))
            contextMenu.areaProps.onContextMenu(event);
    };

    const openMenuFromKey = (event: ReactKeyboardEvent) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;

        const row = (event.target as Element).closest('[role="row"][data-key]');
        if (!row || !event.currentTarget.contains(row) || !selectMenuFile(row)) return;

        event.preventDefault();
        event.stopPropagation();
        const rect = row.getBoundingClientRect();
        contextMenu.openAt(rect.left, rect.bottom);
    };

    // A plain press opens the row's diff (the list selects it on its own); a press with a modifier only selects, and a press on the tick is the tick's.
    const openFromClick = (event: MouseEvent) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

        const target = event.target as Element;
        const row = target.closest('[role="row"][data-key]');
        const path = row?.getAttribute('data-key');
        if (!row || !path || target.closest('label, input') || row.getAttribute('aria-disabled') === 'true') return;

        show(path);
    };

    const show = (path: string) => {
        if (mergeGroup === undefined) model.showFile(path);
        else model.showUncommittedFile(path);
    };

    const discard = () => {
        if (!discardFile) return;
        openDiscardDialog({
            file: discardFile,
            discard: () => discardChanges(model, transport, discardFile.path),
        });
    };

    const discardSelection = () => {
        const chosen = selectionDiscardable;
        if (chosen.length === 0) return;
        openDiscardFilesDialog({
            files: chosen,
            discard: discardFiles(
                model,
                transport,
                chosen.map(file => file.path)
            ),
        });
    };

    if (files.length === 0) return null;

    return (
        <div
            onContextMenu={openMenu}
            onKeyDown={openMenuFromKey}
            onClickCapture={openFromClick}
            onPointerDownCapture={event => {
                if (isMacControl(event)) event.stopPropagation();
            }}
        >
            <GridList
                className={styles.fileList}
                aria-label={
                    mergeGroup === 'conflicts'
                        ? m.desktop_workspace_conflicting_files()
                        : m.desktop_workspace_files_to_commit()
                }
                size="sm"
                selectionMode={selectable ? 'multiple' : 'none'}
                selectionBehavior={selectable ? 'replace' : undefined}
                // The list's own set, kept as it is: it holds the anchor of a Shift range.
                selectedKeys={selectable ? selected : undefined}
                onSelectionChange={keys =>
                    setSelected(keys === 'all' ? new Set(files.map(file => file.path)) : (keys as Set<string>))
                }
                escapeKeyBehavior={selectable ? 'clearSelection' : 'none'}
                // Enter opens the focused row's diff; a press is `openFromClick`'s (with a selection, the list's own press only selects).
                onAction={key => show(String(key))}
            >
                <For each={[...files]}>
                    {file => <CommitFileRow key={file.path} file={file} draft={draft} mergeGroup={mergeGroup} />}
                </For>
            </GridList>
            {contextMenu.isOpen && menuFile && severalMenu && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <Menu
                        aria-label={m.common_file_actions()}
                        size="sm"
                        onAction={key => {
                            close();
                            if (key === 'stash')
                                void saveStashChanges(
                                    stashes,
                                    selection.map(file => file.path)
                                );
                            else discardSelection();
                        }}
                    >
                        {allowStash && (
                            <MenuItem
                                id="stash"
                                icon={<Archive aria-hidden="true" />}
                                text={m.desktop_git_stash_files_menu({ count: selection.length })}
                            />
                        )}
                        <MenuItem
                            id="discard"
                            icon={<Undo aria-hidden="true" />}
                            isDanger
                            isDisabled={selectionDiscardable.length === 0}
                            text={m.desktop_git_discard_files_menu({ count: selectionDiscardable.length })}
                        />
                    </Menu>
                </Popover>
            )}
            {contextMenu.isOpen && menuFile && !severalMenu && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <PathMenu
                        target={placeTarget(model.facts.key.projectId, place, menuFile.path)}
                        expectGone={menuFile.kind === 'deleted'}
                        extra={[
                            ...(allowStash
                                ? [
                                      {
                                          id: 'stash',
                                          label: m.desktop_git_stash_changes(),
                                          icon: <Archive aria-hidden="true" />,
                                          run: () => void saveStashChanges(stashes, [menuFile.path]),
                                      },
                                  ]
                                : []),
                            ...(discardFile
                                ? [
                                      {
                                          id: 'discard',
                                          label: m.desktop_workspace_discard_changes(),
                                          icon: <Undo aria-hidden="true" />,
                                          isDanger: true,
                                          run: discard,
                                      },
                                  ]
                                : []),
                        ]}
                        onClose={close}
                    />
                </Popover>
            )}
        </div>
    );
});

/**
 * The heading of the checklist, with the tick of every file. A right-click on it (or the menu key on its tick) opens a menu with `Discard all changes…` for every file of the list that can be
 * discarded.
 */
const ChangedFilesHeading = observer(function ChangedFilesHeading({
    files,
    draft,
    children,
}: {
    files: readonly CommitFile[];
    draft: CommitDraft;
    children: ReactNode;
}) {
    const { model } = draft;
    const transport = usePlaceTransport();
    const stashes = useBranchStashes(model.facts);
    const contextMenu = useContextMenu();
    const { close } = contextMenu;
    const discardable = discardableOf(files, checklistDiscardable(draft));
    // `all changes` only when it is: a file that cannot be discarded (a conflict, a submodule) makes it a count, as the menu of a selection says it.
    const everyFile = discardable.length === files.length;

    useEffect(() => () => close(), [close, model]);

    const discardAll = () => {
        if (discardable.length === 0) return;
        openDiscardFilesDialog({
            files: discardable,
            all: everyFile,
            discard: discardFiles(
                model,
                transport,
                discardable.map(file => file.path)
            ),
        });
    };

    return (
        <div
            data-changed-files-heading=""
            onContextMenu={contextMenu.areaProps.onContextMenu}
            onKeyDown={event => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                event.preventDefault();
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                contextMenu.openAt(rect.left, rect.bottom);
            }}
        >
            {children}
            {contextMenu.isOpen && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <Menu
                        aria-label={m.desktop_conversation_changed_files()}
                        size="sm"
                        onAction={key => {
                            close();
                            if (key === 'stash-all') void saveStashChanges(stashes);
                            else discardAll();
                        }}
                    >
                        {stashes.canSave && !draft.writing && (
                            <MenuItem
                                id="stash-all"
                                icon={<Archive aria-hidden="true" />}
                                text={m.desktop_git_stash_all_changes_menu()}
                            />
                        )}
                        <MenuItem
                            id="discard-all"
                            icon={<Undo aria-hidden="true" />}
                            isDanger
                            isDisabled={discardable.length === 0}
                            text={
                                everyFile
                                    ? m.desktop_git_discard_all_changes_menu()
                                    : m.desktop_git_discard_files_menu({ count: discardable.length })
                            }
                        />
                    </Menu>
                </Popover>
            )}
        </div>
    );
});

function CommitSectionHeading({
    label,
    count,
    leading,
}: {
    label: string;
    count?: string | number;
    leading?: ReactNode;
}) {
    return (
        <div className={styles.header}>
            {leading}
            <Text as="h3" variant="xs" weight="medium" color="secondary" truncate>
                {label}
            </Text>
            {count !== undefined && (
                <Text variant="xs" color="secondary" className={styles.count}>
                    {count}
                </Text>
            )}
        </div>
    );
}

/**
 * The sidebar's commit checklist and message. Cmd or Ctrl and Enter uses the same action as the button.
 * Shift or the menu offers the other action for this commit.
 * A clean checkout still has a message field and a disabled commit button.
 */
type CommitBoxProps = { model: PlaceChanges; place: Place; refresh?: () => void };

export function CommitBox(props: CommitBoxProps) {
    return <NativeCommitBox {...props} />;
}

const NativeCommitBox = observer(function NativeCommitBox({ model, place, refresh: onRefresh }: CommitBoxProps) {
    const root = useRootStore();
    const { agents } = useAgents();
    const remote = useRemoteActions(model.facts);
    const device = { root, remote, canWrite: writesCommitMessages(commitMessageAgent(agents)) };
    const transport = usePlaceTransport();
    const [shiftHeld, setShiftHeld] = useState(false);
    const refresh = () => {
        refreshFolderGit(model.facts.key.projectId, model.facts.key.folderId);
        gitFactsOf(transport).refresh(model.facts.key);
        onRefresh?.();
    };
    const draft = commitDraftOf(model, transport, refresh, remote);
    const canWrite = device.canWrite;
    const failure = draft.failure;
    useEffect(() => {
        if (!failure || draft.failure !== failure) return;
        const retry =
            failure.what === 'sync' && isFetchFirst(failure.message) && failure.syncBranch
                ? () => {
                      retryGitSync(remote, failure.syncBranch!);
                  }
                : undefined;
        showGitFailure(
            failure.what === 'sync'
                ? m.desktop_workspace_sync_failed()
                : failure.what === 'generate'
                  ? m.desktop_workspace_could_not_generate_message()
                  : m.desktop_workspace_commit_failed(),
            failure,
            retry,
            transport
        );
        draft.dismissFailure();
    }, [draft, failure, remote, device, transport]);
    const { generation } = model.facts;
    const scope = model.effectiveScope;
    const names = draft.files.map(file => file.path).join('\0');

    useEffect(() => {
        const trackShift = (event: KeyboardEvent) => setShiftHeld(event.shiftKey);
        const releaseShift = () => setShiftHeld(false);

        window.addEventListener('keydown', trackShift, true);
        window.addEventListener('keyup', trackShift, true);
        window.addEventListener('blur', releaseShift);

        return () => {
            window.removeEventListener('keydown', trackShift, true);
            window.removeEventListener('keyup', trackShift, true);
            window.removeEventListener('blur', releaseShift);
        };
    }, []);

    // The list is read for each round of the facts, as the scope's list is; a scope that is the uncommitted one is read by the tab itself.
    useEffect(() => model.syncUncommitted(generation), [model, generation, scope]);
    // Files that went are forgotten, so one that comes back is ticked again.
    useEffect(() => draft.reconcile(), [draft, names]);
    // A resolved merge commits with the message git prepared, unless the person has written one.
    const mergeSubject = draft.mergeSubject;

    useEffect(() => {
        if (mergeSubject) draft.prefill(mergeSubject);
    }, [draft, mergeSubject]);

    const status = model.facts.status.value;
    const mergeStatus = status?.isRepository && status.merging ? status : undefined;
    const merging = mergeStatus?.merging;

    if (model.isRepository === false || (!draft.known && !merging && !draft.rebasing)) return null;

    const { files } = draft;
    const mergeFiles = mergeStatus ? mergeChecklist(mergeStatus.entries, files) : undefined;
    const commitFiles = mergeFiles?.staged ?? files;
    const conflicts = merging?.conflicts ?? 0;
    const generating = draft.busy === 'generate';
    const generateLabel = generating
        ? m.desktop_workspace_stop_generating_commit_message()
        : m.desktop_workspace_generate_commit_message();
    const hasFiles = commitFiles.length > 0;
    const ticked = mergeFiles ? commitFiles.length : draft.ticked.length;
    const noStagedFiles = mergeStatus !== undefined && !hasFiles && !mergeStatus.truncated;
    const heading = noStagedFiles
        ? m.desktop_workspace_no_staged_files()
        : mergeFiles || hasFiles
          ? m.desktop_conversation_changed_files()
          : m.desktop_workspace_no_changed_files();
    const count = hasFiles
        ? mergeFiles
            ? commitFiles.length
            : m.desktop_connections__v0_of_v1({ v0: ticked, v1: commitFiles.length })
        : undefined;
    const showConflicts = mergeFiles !== undefined && conflicts > 0;
    const truncationNotice = mergeStatus
        ? mergeStatus.truncated && m.desktop_git_visible_merge_files({ count: mergeStatus.entries.length })
        : draft.truncated && m.desktop_git_visible_changed_files({ count: files.length });
    const hasChangesToCommit = hasFiles || merging !== undefined;
    const syncsByDefault = device ? draft.syncsByDefault : false;
    const hasCommit = merging ? draft.concluding : ticked > 0;
    const commitAndSync = !!device && hasCommit && syncsByDefault !== shiftHeld;
    const target = commitTarget(status);
    const localLabel = merging ? m.desktop_workspace_complete_merge() : commitLabel(ticked);
    const localOnlyLabel = merging
        ? m.desktop_workspace_complete_merge_locally()
        : m.desktop_workspace_commit_locally();
    const syncLabel = merging ? m.desktop_workspace_complete_merge_and_sync() : m.desktop_workspace_commit_and_sync();
    const label =
        draft.busy === 'sync'
            ? draft.syncPhase
                ? SYNC_WORDS[draft.syncPhase]
                : m.desktop_workspace_syncing()
            : shiftHeld && hasCommit
              ? commitAndSync
                  ? syncLabel
                  : localOnlyLabel
              : localLabel;
    const alternateBlock = device ? (syncsByDefault ? undefined : draft.syncBlock) : undefined;
    const reason = hasChangesToCommit
        ? (draft.commitReason ?? (commitAndSync && draft.busy === undefined ? draft.syncBlock : undefined))
        : undefined;
    const commit = (shift: boolean) => {
        if (draft.merging && remote.busy) return;
        void draft.commit(shift ? !syncsByDefault : undefined);
    };
    const mayAbortMerge = () => draft.merging !== undefined && !draft.writing && !remote.busy;
    const canAbortMerge = mayAbortMerge();
    const mergeActionBusy = merging !== undefined && remote.busy;
    const showAlternate = !merging || draft.concluding;
    const canCommitAlternate = showAlternate && draft.canCommit && !mergeActionBusy;
    const menuLabel = merging ? m.desktop_workspace_merge_actions() : 'More ways to commit';
    const commitProps = {
        color: 'contrast',
        size: 'sm',
        fullWidth: true,
        contentClassName: styles.commitContent,
        isDisabled: mergeActionBusy || !(commitAndSync ? draft.canCommitAndSync : draft.canCommit),
        disabledReason: reason,
        isPending: draft.writing,
        tooltip:
            hasChangesToCommit && reason === undefined && !merging && !commitAndSync && target
                ? m.desktop_git_commit_to({ name: target.name })
                : undefined,
        tooltipPlacement: 'top',
        onPress: (event: PressEvent) => commit(event.shiftKey),
        children: label,
    } satisfies Omit<SplitButtonProps, 'menu' | 'menuLabel'>;

    return (
        <section className={styles.root} aria-label={m.desktop_workspace_commit()}>
            {draft.rebasing && (
                <Text variant="xs" color="warning" role="status">
                    {m.desktop_git_rebase_paused()}
                </Text>
            )}
            {!mergeFiles && hasFiles ? (
                <ChangedFilesHeading files={commitFiles} draft={draft}>
                    <CommitSectionHeading
                        label={heading}
                        count={count}
                        leading={
                            <Checkbox
                                size="sm"
                                color="contrast"
                                isSelected={draft.allTicked}
                                isIndeterminate={!draft.allTicked && !draft.noneTicked}
                                isDisabled={draft.writing}
                                aria-label={m.desktop_workspace_tick_every_file()}
                                onChange={on => draft.setAll(on)}
                            />
                        }
                    />
                </ChangedFilesHeading>
            ) : (
                <CommitSectionHeading
                    label={showConflicts ? m.desktop_workspace_conflicts() : heading}
                    count={
                        showConflicts
                            ? mergeFiles.conflicts.length < conflicts
                                ? m.desktop_connections__v0_of_v1({ v0: mergeFiles.conflicts.length, v1: conflicts })
                                : conflicts
                            : count
                    }
                />
            )}

            {(hasFiles || conflicts > 0) && (
                <Scrollable className={styles.list} contentClass={styles.rows}>
                    {showConflicts && (
                        <>
                            <CommitFileList
                                files={mergeFiles.conflicts}
                                place={place}
                                draft={draft}
                                mergeGroup="conflicts"
                            />
                            <CommitSectionHeading label={heading} count={count} />
                        </>
                    )}
                    <CommitFileList
                        files={commitFiles}
                        place={place}
                        draft={draft}
                        mergeGroup={mergeFiles ? 'staged' : undefined}
                    />
                </Scrollable>
            )}
            {truncationNotice && (
                <Text variant="xs" color="secondary">
                    {truncationNotice}
                </Text>
            )}

            <Textarea
                variant="bordered"
                size="sm"
                rows={3}
                isResizable={false}
                aria-label={m.desktop_workspace_commit_message()}
                placeholder={generating ? m.desktop_workspace_writing_the_message() : m.desktop_workspace_message()}
                value={draft.message}
                isReadOnly={draft.busy !== undefined}
                alwaysShowEndAction
                endAction={
                    device &&
                    ((!merging && !draft.rebasing) || generating) && (
                        <Button
                            variant="ghost"
                            color="primary"
                            size="xs"
                            iconOnly
                            isDisabled={!generating && canWrite && !draft.canGenerate}
                            aria-label={generateLabel}
                            aria-haspopup={!generating && !canWrite ? 'dialog' : undefined}
                            tooltip={
                                generating || canWrite
                                    ? (!generating && draft.generateBlock) || generateLabel
                                    : m.desktop_workspace_set_up_commit_message_generation()
                            }
                            tooltipPlacement="top"
                            onPress={() => {
                                if (generating) draft.stopGenerating();
                                else if (canWrite) void draft.generate();
                                else openDeviceSettings(device.root, 'source-control', transport);
                            }}
                        >
                            {generating ? (
                                <Spinner size="xxs" className={styles.generateProgress} aria-hidden="true" />
                            ) : (
                                <AiStar aria-hidden="true" />
                            )}
                        </Button>
                    )
                }
                onChange={text => draft.setMessage(text)}
                onKeyDown={event => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        commit(event.shiftKey);
                    }
                }}
            />

            <SplitButton
                {...commitProps}
                wrap
                menuLabel={menuLabel}
                menuTooltip={menuLabel}
                isMenuDisabled={!canCommitAlternate && !canAbortMerge}
                menuPlacement="top end"
                menuWidth={220}
                menu={
                    <Menu
                        aria-label={merging ? menuLabel : m.desktop_workspace_commit()}
                        size="sm"
                        onAction={key => {
                            if (key === 'abort') abortMerge(remote, mayAbortMerge);
                            else commit(true);
                        }}
                    >
                        {showAlternate && (
                            <MenuItem
                                id={syncsByDefault ? 'local' : 'sync'}
                                icon={syncsByDefault ? undefined : <Refresh />}
                                text={syncsByDefault ? localOnlyLabel : syncLabel}
                                description={alternateBlock}
                                stacked={alternateBlock !== undefined}
                                isDisabled={!canCommitAlternate || alternateBlock !== undefined}
                            />
                        )}
                        {merging && (
                            <MenuItem
                                id="abort"
                                icon={<Undo />}
                                text={m.desktop_workspace_abort_merge()}
                                isDisabled={!canAbortMerge}
                            />
                        )}
                    </Menu>
                }
            />

            {/* Several chats share a place, so a commit that goes straight to the branch the work is compared with is said before it is made. */}
            {hasChangesToCommit && target?.onBase && (
                <Text
                    variant="xs"
                    color="secondary"
                    role="note"
                >{`Committing to ${target.name}, the base branch`}</Text>
            )}
        </section>
    );
});
