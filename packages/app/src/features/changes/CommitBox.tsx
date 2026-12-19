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
import { AiStar, Refresh, Undo } from '@clowdy/icons/14';
import { commitMessageAgent, writesCommitMessages } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { type MouseEvent, type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useAgents, useProjectUi, useRootStore } from '../../stores';
import { appendTextIntoComposer } from '../chats/composerBridge';
import { PathMenu, placeTarget, refreshFolderGit } from '../openWith';
import { ChangeKindGlyph } from './ChangeKindGlyph';
import styles from './CommitBox.module.css';
import { commitDraftOf } from './CommitDraft';
import { commitLabel, commitTarget, isFetchFirst, SYNC_WORDS } from './changesActions';
import { confirmAbortMerge } from './confirmAbortMerge';
import { openDiscardDialog } from './DiscardDialog';
import { discardChanges } from './discardChanges';
import { discardableFiles } from './discardRules';
import { retryGitSync, showGitFailure } from './GitFailureDialog';
import { gitFactsOf, placeRef } from './gitFacts';
import { useRemoteActions } from './useRemoteActions';

import type { GitChangedFile, GitStatusEntry } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { PressEvent } from 'react-aria-components';
import type { Place } from '../sidePanel/currentPlace';
import type { CommitDraft } from './CommitDraft';
import type { PlaceChanges } from './PlaceChanges';

type CommitFile = Pick<GitChangedFile, 'path' | 'kind' | 'additions' | 'deletions'>;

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
export function CommitFileRow({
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
    const countLabel = counts && fileDiffStatLabel(counts.additions, counts.deletions);
    return (
        <GridListItem
            id={file.path}
            className={styles.fileRow}
            data-diff-row
            textValue={file.path}
            aria-label={countLabel ? `${file.path}, ${countLabel}` : undefined}
            isDisabled={draft.writing}
            icon={
                mergeGroup === undefined ? (
                    <Checkbox
                        size="sm"
                        isSelected={draft.isTicked(file.path)}
                        isDisabled={draft.writing}
                        aria-label={file.path}
                        aria-describedby={counts ? countsId : undefined}
                        onChange={on => draft.setTicked(file.path, on)}
                    />
                ) : undefined
            }
            endAffix={
                counts && (counts.additions > 0 || counts.deletions > 0) ? (
                    <DiffStat added={counts.additions} removed={counts.deletions} />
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
}

/**
 * The checklist of the files a commit takes. A right-click on a row (or the menu key on it) opens the menu of its path (`PathMenu`: Open in Files, the copies of the path, `Open in…`),
 * with `Discard changes…` at its end for a file whose uncommitted changes can be discarded.
 */
function CommitFileList({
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
    const contextMenu = useContextMenu();
    const [menuPath, setMenuPath] = useState<string>();
    const { close } = contextMenu;
    // This checklist always represents uncommitted files, regardless of the diff's scope or the checkboxes.
    const discardable =
        draft.writing || model.facts.switching || mergeGroup === 'conflicts'
            ? undefined
            : discardableFiles('uncommitted', model.uncommitted);
    const menuFile = menuPath ? files.find(file => file.path === menuPath) : undefined;
    const discardFile = menuFile && discardable?.get(menuFile.path);

    useEffect(() => () => close(), [close, model]);
    useEffect(() => {
        if (contextMenu.isOpen && !menuFile) close();
    }, [contextMenu.isOpen, menuFile, close]);

    const selectMenuFile = (row: Element | null) => {
        const path = row?.getAttribute('data-key');
        if (!path || !files.some(file => file.path === path)) return false;

        setMenuPath(path);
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

    const discard = () => {
        if (!discardFile) return;
        openDiscardDialog({
            file: discardFile,
            discard: () => discardChanges(model, transport, discardFile.path),
        });
    };

    if (files.length === 0) return null;

    return (
        <div onContextMenu={openMenu} onKeyDown={openMenuFromKey}>
            <GridList
                aria-label={
                    mergeGroup === 'conflicts'
                        ? m.desktop_workspace_conflicting_files()
                        : m.desktop_workspace_files_to_commit()
                }
                size="sm"
                onAction={key => {
                    const path = String(key);

                    // A press on the row opens the file's diff; its tick is the checkbox's own.
                    if (mergeGroup === undefined) model.showFile(path);
                    else model.showUncommittedFile(path);
                }}
            >
                <For each={[...files]}>
                    {file => <CommitFileRow key={file.path} file={file} draft={draft} mergeGroup={mergeGroup} />}
                </For>
            </GridList>
            {contextMenu.isOpen && menuFile && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <PathMenu
                        target={placeTarget(model.facts.key.projectId, place, menuFile.path)}
                        expectGone={menuFile.kind === 'deleted'}
                        extra={
                            discardFile
                                ? [
                                      {
                                          id: 'discard',
                                          label: m.desktop_workspace_discard_changes(),
                                          icon: <Undo aria-hidden="true" />,
                                          isDanger: true,
                                          run: discard,
                                      },
                                  ]
                                : undefined
                        }
                        onClose={close}
                    />
                </Popover>
            )}
        </div>
    );
}

function ConflictActions({
    abortDisabled,
    abortPending,
    onAbort,
}: {
    abortDisabled: boolean;
    abortPending: boolean;
    onAbort: () => void;
}) {
    const ui = useProjectUi();

    const ask = () => {
        if (appendTextIntoComposer('Resolve the merge conflicts')) ui.showChat();
    };

    return (
        <div className={styles.conflictActions}>
            <Button
                variant="ghost"
                color="primary"
                size="xs"
                truncate
                aria-label={m.desktop_workspace_ask_agent_to_resolve_conflicts()}
                onPress={ask}
            >
                <AiStar aria-hidden="true" />
                <span className={styles.conflictActionLabel}>{m.desktop_git_ask_agent()}</span>
            </Button>
            <Button
                variant="bordered"
                color="secondary"
                size="xs"
                truncate
                tooltip={m.desktop_workspace_abort_merge()}
                isDisabled={abortDisabled}
                isPending={abortPending}
                onPress={onAbort}
            >
                <span className={styles.conflictActionLabel}>{m.desktop_git_conflict_cancel()}</span>
            </Button>
        </div>
    );
}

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
    const abortMerge = () => {
        if (!mayAbortMerge()) return;
        confirmAbortMerge(async () => {
            if (mayAbortMerge()) await remote.run('abort');
        });
    };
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
            <CommitSectionHeading
                label={showConflicts ? m.desktop_workspace_conflicts() : heading}
                count={
                    showConflicts
                        ? mergeFiles.conflicts.length < conflicts
                            ? m.desktop_connections__v0_of_v1({ v0: mergeFiles.conflicts.length, v1: conflicts })
                            : conflicts
                        : count
                }
                leading={
                    !mergeFiles &&
                    hasFiles && (
                        <Checkbox
                            size="sm"
                            isSelected={draft.allTicked}
                            isIndeterminate={!draft.allTicked && !draft.noneTicked}
                            isDisabled={draft.writing}
                            aria-label={m.desktop_workspace_tick_every_file()}
                            onChange={on => draft.setAll(on)}
                        />
                    )
                }
            />
            {showConflicts && (
                <ConflictActions
                    abortDisabled={!canAbortMerge}
                    abortPending={remote.running === 'abort'}
                    onAbort={abortMerge}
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
                                else device.root.ui.openSettings('source-control');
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
                            if (key === 'abort') abortMerge();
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
