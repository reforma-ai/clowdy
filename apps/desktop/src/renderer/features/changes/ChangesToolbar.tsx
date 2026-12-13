import { DiffStat } from '@clowdy/components/DiffStat';
import { SearchInput } from '@clowdy/components/Input';
import { ListBoxHeader, ListBoxItem, ListBoxSection } from '@clowdy/components/List';
import { PanelHeader } from '@clowdy/components/Panel';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CollapseAll, ExpandAll, EyeOff, RowsWrap } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import { Collection } from 'react-aria-components';

import styles from './ChangesToolbar.module.css';
import viewStyles from './ChangesView.module.css';
import { isRunScope, LAST_RUN_TOOLTIP, scopeOptions } from './changeScopes';
import { summaryOf } from './summary';
import { VIEWED_TEXT } from './viewedMarks';

import type { GitScope } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { PlaceChanges } from './PlaceChanges';

/** The placeholder of the filter field, which teaches its syntax by showing it. */
export const FILTER_PLACEHOLDER = 'Filter files, e.g. *.md, docs/**, !*.test.ts';

/** The line under the filter: how many files and lines the list has (of the ones the filter shows), and what to know about it. */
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
 * The bars over the cards: the scope menu, a button that folds all shown cards or opens them when all are folded, the Hide viewed toggle, and, where the sidebar's button goes when the sidebar is hidden (`end`, the
 * same place as the one in the sidebar's own header, so it does not move), then the filter and the summary of the list. The scope menu has all changes, the branch against its base
 * while there is a base, what is not committed, the open chat's last run while it has one, and one entry for each commit of the branch, newest first.
 */
export function ChangesToolbar({ model, end }: { model: PlaceChanges; end?: ReactNode }) {
    const [openedAt, setOpenedAt] = useState(Date.now);
    const options = scopeOptions(model.base, model.runScope, openedAt);
    const sections = [
        { id: 'filters', title: 'Filters', options: options.filter(option => !option.commit) },
        { id: 'commits', title: m.desktop_workspace_commits(), options: options.filter(option => option.commit) },
    ].filter(section => section.options.length > 0);
    const allFolded = model.allFolded;
    const foldAction = allFolded ? 'Expand all' : 'Collapse all';

    return (
        <>
            <PanelHeader className={viewStyles.pickerHeader}>
                {/* The tooltip of the run's scope is the wrapper's, which has no box of its own: the button keeps the place it had. */}
                <span className={styles.titled} title={isRunScope(model.effectiveScope) ? LAST_RUN_TOOLTIP : undefined}>
                    <Select
                        aria-label={m.desktop_workspace_changes_to_show()}
                        size="sm"
                        variant="filling"
                        valueDisplay="text"
                        className={styles.scope}
                        triggerClassName={styles.scopeTrigger}
                        popoverClassName={styles.scopeList}
                        placement="bottom start"
                        items={sections}
                        selectedKey={model.effectiveScope}
                        onOpenChange={open => {
                            if (open) setOpenedAt(Date.now());
                        }}
                        onSelectionChange={(key: unknown) => typeof key === 'string' && model.setScope(key as GitScope)}
                    >
                        {section => (
                            <ListBoxSection id={section.id} aria-label={section.title}>
                                {section.id === 'commits' && <ListBoxHeader>{section.title}</ListBoxHeader>}
                                <Collection items={section.options}>
                                    {item => (
                                        <ListBoxItem
                                            id={item.scope}
                                            text={item.label}
                                            description={item.note}
                                            stacked
                                        />
                                    )}
                                </Collection>
                            </ListBoxSection>
                        )}
                    </Select>
                </span>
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
                    {end}
                </PanelHeader.Actions>
            </PanelHeader>
            <div className={styles.filter}>
                <SearchInput
                    size="sm"
                    variant="filled"
                    className={styles.input}
                    placeholder={FILTER_PLACEHOLDER}
                    aria-label={m.common_filter_files()}
                    value={model.filter}
                    onChange={(value: string) => model.setFilter(value)}
                />
            </div>
            <Summary model={model} />
        </>
    );
}
