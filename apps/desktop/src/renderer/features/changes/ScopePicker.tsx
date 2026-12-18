import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { cn } from '@clowdy/lib';
import { commitScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { PickerList, type PickerOption } from '../../shared/PickerPopover';
import pickerStyles from '../../shared/PickerPopover.module.css';
import { useNow } from '../../shared/useNow';
import { CommitAvatars, formatCommitAuthors } from './CommitAvatars';
import { commitTime, isRunScope, LAST_RUN_TOOLTIP, matchesCommitQuery, scopeOptions } from './changeScopes';
import styles from './ScopePicker.module.css';

import type { GitCommit, GitScope } from '@clowdy/protocol';
import type { PlaceChanges } from './PlaceChanges';

function CommitOptionDescription({ commit, now }: { commit: GitCommit; now: number }) {
    const authors = formatCommitAuthors(commit);
    const when = commitTime(commit.committedAt, now);

    return (
        <span className={styles.commitMeta}>
            <CommitAvatars commit={commit} />
            <span className={styles.commitAuthors}>{authors}</span>
            {when && <span className={styles.commitTime}>{when}</span>}
            <span className={styles.commitSha}>{commit.shortSha}</span>
        </span>
    );
}

function commitToOption(commit: GitCommit, group: string, groupLabel: () => string, now: number): PickerOption {
    const subject = commit.subject || m.desktop_git_no_commit_message();

    return {
        id: commitScope(commit.sha),
        label: subject,
        description: <CommitOptionDescription commit={commit} now={now} />,
        stacked: true,
        group,
        groupLabel,
    };
}

function currentScopeLabel(model: PlaceChanges, options: ReturnType<typeof scopeOptions>): string {
    const matched = options.find(option => option.scope === model.effectiveScope);
    if (matched) return matched.label;
    const selected = model.selectedCommit;
    if (selected) return selected.subject || m.desktop_git_no_commit_message();
    return model.effectiveScope;
}

/**
 * Scope & commit history selector in `ChangesToolbar`: lists base comparison scopes (`All changes`, `Branch`, `Uncommitted`, `Last run`),
 * branch-ahead commits (`Branch commits`), and paginated, searchable repository history (`History`) with author/co-author avatars.
 */
export const ScopePicker = observer(function ScopePicker({ model }: { model: PlaceChanges }) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const now = useNow();
    const baseOptions = scopeOptions(model.base, model.runScope, now);
    const label = currentScopeLabel(model, baseOptions);
    const isRun = isRunScope(model.effectiveScope);

    useEffect(() => {
        if (!open) return;
        setQuery('');
        void model.loadHistory('');
        return () => model.cancelHistorySearch();
    }, [open, model]);

    const options = useMemo((): PickerOption[] => {
        const trimmed = query.trim().toLowerCase();
        const words = trimmed.split(/\s+/).filter(Boolean);
        const filterTop = baseOptions
            .filter(option => !option.commit)
            .filter(option => {
                if (words.length === 0) return true;
                const haystack = `${option.label}\n${option.note}`.toLowerCase();
                return words.every(word => haystack.includes(word));
            })
            .map(
                (option): PickerOption => ({
                    id: option.scope,
                    label: option.label,
                    description: option.note,
                    stacked: true,
                })
            );

        const branchCommits =
            model.base?.state === 'ready' && model.base.ahead > 0
                ? model.base.commits.filter(commit => matchesCommitQuery(commit, query))
                : [];
        const branchShas = new Set(branchCommits.map(commit => commit.sha));
        const historyCommits = model.historyCommits.filter(commit => !branchShas.has(commit.sha));

        return [
            ...filterTop,
            ...branchCommits.map(commit =>
                commitToOption(commit, 'branch-commits', m.desktop_conversation_branch_commits, now)
            ),
            ...historyCommits.map(commit => commitToOption(commit, 'history', m.desktop_workspace_history, now)),
        ];
    }, [baseOptions, model.base, model.historyCommits, query, now]);

    return (
        <span className={styles.titled} title={isRun ? LAST_RUN_TOOLTIP : undefined}>
            <PopoverTrigger isOpen={open} onOpenChange={setOpen}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    className={styles.trigger}
                    aria-label={m.desktop_workspace_changes_to_show()}
                    aria-haspopup="listbox"
                    aria-expanded={open}
                >
                    <Text variant="sm" weight="medium" truncate className={styles.triggerLabel}>
                        {label}
                    </Text>
                    <ChevronDown size={10} aria-hidden="true" className={styles.chevron} />
                </Button>

                <Popover
                    placement="bottom start"
                    spacing="xs"
                    className={cn(pickerStyles.popover, styles.popover)}
                    aria-label={m.desktop_workspace_changes_to_show()}
                    data-picker-popover=""
                >
                    <PickerList
                        options={options}
                        selectedIds={[model.effectiveScope]}
                        highlightSelected
                        aria-label={m.desktop_workspace_changes_to_show()}
                        placeholder={m.desktop_workspace_filter_commits()}
                        loading={model.historyLoading || model.historyLoadingMore}
                        filter={null}
                        onQueryChange={next => {
                            setQuery(next);
                            model.searchHistory(next);
                        }}
                        onScrollNearEnd={() => void model.loadMoreHistory()}
                        onPick={id => {
                            model.setScope(id as GitScope);
                            setOpen(false);
                        }}
                    />
                    {(model.historyError || model.historyNextOffset !== undefined) && (
                        <div className={styles.footer}>
                            {model.historyError && (
                                <Text variant="xs" color="danger" className={styles.errorNote}>
                                    {model.historyError}
                                </Text>
                            )}
                            {model.historyNextOffset !== undefined && (
                                <Button
                                    variant="transparent"
                                    color="secondary"
                                    size="xs"
                                    fullWidth
                                    isPending={model.historyLoadingMore}
                                    onPress={() => void model.loadMoreHistory()}
                                >
                                    {m.desktop_workspace_load_more_commits()}
                                </Button>
                            )}
                        </div>
                    )}
                </Popover>
            </PopoverTrigger>
        </span>
    );
});
