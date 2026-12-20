import { DiffStat } from '@clowdy/components/DiffStat';
import { SearchInput } from '@clowdy/components/Input';
import { PanelHeader } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CollapseAll, ExpandAll, EyeOff, RowsWrap, Search } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useRef, useState } from 'react';

import styles from './ChangesToolbar.module.css';
import viewStyles from './ChangesView.module.css';
import { CommitHeader } from './CommitHeader';
import { isCommitScope } from './changeScopes';
import { ScopePicker } from './ScopePicker';
import { summaryOf } from './summary';
import { VIEWED_TEXT } from './viewedMarks';

import type { RemoteRepository } from './forgeWords';
import type { PlaceChanges } from './PlaceChanges';

/** The line under the filter/commit header: how many files and lines the list has (of the ones the filter shows), and what to know about it. */
const Summary = observer(function Summary({ model }: { model: PlaceChanges }) {
    const { changes } = model;

    // A list with no file has the empty state to say so, which says why; totals of nothing would only repeat it.
    if (!changes || changes.fileCount === 0) return null;

    const summary = summaryOf(changes, model.matchingFiles, model.viewedCount);
    const refused = model.viewed.error;

    return (
        <div className={styles.summary} role="status" aria-label={m.desktop_workspace_summary_of_the_changes()}>
            <Text variant="xs" color="secondary" className={styles.fileCount}>
                {summary.files}
                {summary.viewed && `, ${summary.viewed}`}
            </Text>
            {summary.notes.map(note => (
                <Text key={note} variant="xs" color="secondary" truncate className={styles.note}>
                    {note}
                </Text>
            ))}
            {refused !== undefined && (
                <Text variant="xs" color="secondary" truncate className={styles.note} title={refused}>
                    {VIEWED_TEXT.notSaved}
                </Text>
            )}
            <span className={styles.totals} title={summary.incomplete ? m.desktop_files_not_counted() : undefined}>
                <DiffStat added={summary.additions} removed={summary.deletions} />
            </span>
        </div>
    );
});

/**
 * The bars over the cards: the searchable scope/history menu, a toggleable file filter, fold/viewed/wrap buttons,
 * the commit detail header when viewing a single commit, and the summary of the list.
 */
export function ChangesToolbar({
    model,
    repository,
    end,
}: {
    model: PlaceChanges;
    repository?: RemoteRepository;
    end?: ReactNode;
}) {
    const [filterOpen, setFilterOpen] = useState(false);
    const filterBoxRef = useRef<HTMLDivElement>(null);
    const showFilter = filterOpen || model.filter !== '';
    const allFolded = model.allFolded;
    const foldAction = allFolded ? 'Expand all' : 'Collapse all';

    const toggleFilter = () => {
        if (showFilter) {
            setFilterOpen(false);
            if (model.filter !== '') model.setFilter('');
            return;
        }
        setFilterOpen(true);
        requestAnimationFrame(() => {
            filterBoxRef.current?.querySelector('input')?.focus();
        });
    };

    return (
        <>
            <PanelHeader className={viewStyles.pickerHeader}>
                <ScopePicker model={model} />
                <PanelHeader.Actions>
                    <PanelHeader.Button
                        aria-label={`${foldAction} files`}
                        tooltip={foldAction}
                        tooltipPlacement="bottom"
                        isDisabled={model.files.length === 0}
                        onPress={() => (allFolded ? model.unfoldAll() : model.foldAll())}
                    >
                        {allFolded ? <ExpandAll /> : <CollapseAll />}
                    </PanelHeader.Button>
                    <PanelHeader.Button
                        aria-label={m.desktop_workspace_hide_viewed()}
                        tooltip={m.desktop_workspace_hide_viewed()}
                        tooltipPlacement="bottom"
                        isPressed={model.hideViewed}
                        className={styles.activeToggle}
                        onPress={() => model.setHideViewed(!model.hideViewed)}
                    >
                        <EyeOff />
                    </PanelHeader.Button>
                    <PanelHeader.Button
                        aria-label={m.desktop_workspace_wrap_lines()}
                        tooltip={m.desktop_workspace_wrap_lines()}
                        tooltipPlacement="bottom"
                        className={styles.activeToggle}
                        isPressed={model.wrapLines}
                        onPress={() => model.setWrapLines(!model.wrapLines)}
                    >
                        <RowsWrap />
                    </PanelHeader.Button>
                    <PanelHeader.Button
                        aria-label={m.common_filter_files()}
                        tooltip={m.common_filter_files()}
                        tooltipPlacement="bottom"
                        isPressed={showFilter}
                        className={styles.activeToggle}
                        onPress={toggleFilter}
                        data-changes-filter-toggle=""
                    >
                        <Search />
                    </PanelHeader.Button>
                    {end}
                </PanelHeader.Actions>
            </PanelHeader>
            {showFilter && (
                <div
                    ref={filterBoxRef}
                    className={styles.filter}
                    data-changes-filter=""
                    onKeyDown={event => {
                        if (event.key === 'Escape' && model.filter === '') {
                            setFilterOpen(false);
                        }
                    }}
                >
                    <SearchInput
                        size="sm"
                        variant="filled"
                        className={styles.input}
                        placeholder={m.desktop_git_filter_files_example()}
                        aria-label={m.common_filter_files()}
                        value={model.filter}
                        onChange={(value: string) => model.setFilter(value)}
                    />
                </div>
            )}
            {isCommitScope(model.effectiveScope) && <CommitHeader model={model} repository={repository} />}
            <Summary model={model} />
        </>
    );
}
