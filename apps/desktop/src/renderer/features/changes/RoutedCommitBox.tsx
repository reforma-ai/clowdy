import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { GridList, Menu, MenuItem } from '@clowdy/components/List';
import { PanelHeader } from '@clowdy/components/Panel';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { CommitFileRow } from './CommitBox';
import styles from './CommitBox.module.css';
import { CommitDraft } from './CommitDraft';
import { openDiscardDialog } from './DiscardDialog';
import { discardableFiles } from './discardRules';
import { placeRef } from './gitFacts';
import routedStyles from './RoutedCommitBox.module.css';
import { routedGitWrites } from './routedGitWrites';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { PlaceChanges } from './PlaceChanges';

export const RoutedCommitBox = observer(function RoutedCommitBox({
    workspace,
    model,
    refresh,
}: {
    workspace: ChatWorkspaceScope;
    model: PlaceChanges;
    refresh: () => void;
}) {
    const writes = useMemo(() => routedGitWrites(workspace), [workspace]);
    const draft = useMemo(
        () =>
            new CommitDraft(
                model,
                {
                    commitGit:
                        writes.commitGit ??
                        (async () => {
                            throw new Error('Commit unavailable');
                        }),
                    generateGitMessage: async () => {
                        throw new Error('Message generation unavailable');
                    },
                },
                refresh,
                {
                    sync: async () => {
                        throw new Error('Sync unavailable');
                    },
                }
            ),
        [model, writes, refresh]
    );
    const generation = model.facts.generation;
    const names = draft.files.map(file => file.path).join('\0');
    useEffect(() => model.syncUncommitted(model.facts.generation), [model, generation]);
    useEffect(() => draft.reconcile(), [draft, names]);
    const context = `Machine ${workspace.target.machineId}, worktree ${workspace.target.place.workspace?.path ?? workspace.target.place.folder.path}`;
    const blocked = draft.merging !== undefined || draft.rebasing;
    const discardable = discardableFiles('uncommitted', model.uncommitted);
    const menu = useContextMenu();
    const [menuPath, setMenuPath] = useState<string>();
    const file = draft.files.find(file => file.path === menuPath);
    const { close } = menu;
    useEffect(() => () => close(), [close, model]);
    useEffect(() => {
        if (menu.isOpen && !file) close();
    }, [menu.isOpen, file, close]);
    const discard = () => {
        if (!file || !writes.discardGit || draft.writing || blocked || !discardable?.has(file.path)) return;
        const revision = file.revision;
        openDiscardDialog({
            file,
            context,
            discard: async () => {
                if (
                    draft.writing ||
                    draft.merging !== undefined ||
                    draft.rebasing ||
                    model.facts.status.stale ||
                    !workspace.isAvailable() ||
                    model.uncommitted?.files.find(current => current.path === file.path)?.revision !== revision
                )
                    throw new Error('Selection changed; reopen the discard confirmation');
                runInAction(() => {
                    draft.busy = 'commit';
                });
                try {
                    return await writes.discardGit!(model.facts.key.projectId, placeRef(model.facts.key), [file.path]);
                } finally {
                    runInAction(() => {
                        draft.busy = undefined;
                    });
                    refresh();
                }
            },
        });
    };
    const selectRow = (target: EventTarget | null) => {
        const row = (target as Element)?.closest('[role="row"][data-key]');
        const path = row?.getAttribute('data-key');
        if (!path || !draft.files.some(file => file.path === path)) return undefined;
        setMenuPath(path);
        return row;
    };
    return (
        <section className={routedStyles.root} aria-label="Commit changes">
            <PanelHeader>
                <Text variant="sm" weight="medium">
                    Commit changes
                </Text>
            </PanelHeader>
            <div className={styles.root}>
                <Text variant="xs" color="secondary">
                    {context}
                </Text>
                <Text variant="xs" color="secondary">
                    Commits use this machine’s Git author, signing configuration and hooks
                </Text>
                {!writes.commitGit && !writes.discardGit && (
                    <Text variant="xs" color="secondary">
                        Read-only changes: this machine has not enabled commit or discard
                    </Text>
                )}
                <div className={styles.header}>
                    <Checkbox
                        size="sm"
                        aria-label="Tick every file"
                        isSelected={draft.allTicked}
                        isIndeterminate={!draft.allTicked && !draft.noneTicked}
                        isDisabled={draft.writing || !writes.commitGit}
                        onChange={on => draft.setAll(on)}
                    />
                    <Text as="h3" variant="xs" weight="medium">
                        Uncommitted changes
                    </Text>
                    <Text variant="xs" color="secondary" className={styles.count}>
                        {draft.ticked.length}/{draft.files.length}
                    </Text>
                </div>
                <Scrollable className={styles.list} contentClass={styles.rows}>
                    <div
                        onContextMenu={event => {
                            if (selectRow(event.target)) menu.areaProps.onContextMenu(event);
                        }}
                        onKeyDown={event => {
                            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                            const row = selectRow(event.target);
                            if (!row) return;
                            event.preventDefault();
                            event.stopPropagation();
                            const rect = row.getBoundingClientRect();
                            menu.openAt(rect.left, rect.bottom);
                        }}
                    >
                        <GridList
                            aria-label="Files to commit"
                            size="sm"
                            onAction={key => model.showUncommittedFile(String(key))}
                        >
                            {draft.files.map(file => (
                                <CommitFileRow key={file.path} file={file} draft={draft} />
                            ))}
                        </GridList>
                    </div>
                </Scrollable>
                {menu.isOpen && file && (
                    <Popover {...menu.popoverProps} placement="bottom start" spacing="xs">
                        <Menu
                            aria-label={`Actions for ${file.path}`}
                            onAction={() => {
                                menu.close();
                                discard();
                            }}
                        >
                            <MenuItem
                                id="discard"
                                isDanger
                                isDisabled={
                                    !writes.discardGit || draft.writing || blocked || !discardable?.has(file.path)
                                }
                            >
                                Discard changes…
                            </MenuItem>
                        </Menu>
                    </Popover>
                )}
                {draft.truncated && (
                    <Text variant="xs" color="secondary">
                        Only the listed files can be selected; more files have changes
                    </Text>
                )}
                <Textarea
                    onKeyDown={event => {
                        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            if (writes.commitGit && !blocked && draft.canCommit) void draft.commit(false);
                        }
                    }}
                    variant="bordered"
                    size="sm"
                    rows={3}
                    isResizable={false}
                    aria-label="Commit message"
                    placeholder="Message"
                    value={draft.message}
                    onChange={value => draft.setMessage(value)}
                    isReadOnly={draft.writing || !writes.commitGit}
                />
                <Button
                    variant="filled"
                    color="primary"
                    size="sm"
                    fullWidth
                    isDisabled={!writes.commitGit || blocked || !draft.canCommit}
                    isPending={draft.writing}
                    onPress={() => void draft.commit(false)}
                >
                    Commit selected files
                </Button>
                {draft.failure && (
                    <Text variant="xs" color="danger" role="alert">
                        {draft.failure.message}
                    </Text>
                )}
            </div>
        </section>
    );
});
