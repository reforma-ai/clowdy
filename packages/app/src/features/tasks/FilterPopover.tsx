import { Button } from '@clowdy/components/Button';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection } from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Check, Robot2, Sliders, User } from '@clowdy/icons/14';
import { useMemo } from 'react';

import { commandTooltip } from '../../hotkeys';
import { useProjectState } from '../../stores';
import styles from './FilterPopover.module.css';
import { LabelDot } from './LabelChips';
import { StatusIcon } from './status';
import { assigneeOptions, currentAssigneeId, UNASSIGNED_ID } from './taskAssignees';
import { facetCount, facetCounts, NO_FILTER, type TaskFilter } from './taskView';

import type { TaskStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Key, Selection } from 'react-aria-components';

export interface FilterPopoverProps {
    filter: TaskFilter;
    onChange: (filter: TaskFilter) => void;
    statuses: readonly TaskStatus[];
    /** Whether the popover is open, for a key that opens it. Without it the popover keeps its own state. */
    isOpen?: boolean;
    onOpenChange?: (isOpen: boolean) => void;
    /** The trigger is the icon alone, with the count of filters on it: for a narrow header. */
    compact?: boolean;
    /** A class for the trigger's word, for a header that hides it by its own width (a container query) rather than by `compact`. */
    labelClassName?: string;
}

/** The facets of the filter, each the field of `TaskFilter` it fills. An option's key is its facet and its id, so one list holds the three. */
const FACETS = { status: 'statusIds', assignee: 'assigneeIds', label: 'labelIds' } as const;

type Facet = keyof typeof FACETS;

const keyOf = (facet: Facet, id: string) => `${facet}:${id}`;

/** The filter a set of chosen options makes, with the search as it was. */
function filterOf(keys: Iterable<Key>, query: string): TaskFilter {
    const filter = { query, statusIds: [] as string[], assigneeIds: [] as string[], labelIds: [] as string[] };

    for (const key of keys) {
        const [facet, ...rest] = String(key).split(':');

        if (facet in FACETS) filter[FACETS[facet as Facet]].push(rest.join(':'));
    }

    return filter;
}

interface Option {
    key: string;
    name: string;
    icon: ReactNode;
    /** How many of the project's tasks the option matches. */
    count: number;
}

/**
 * "Filter": the project's statuses, the people a task can be assigned to and its labels, as one list of options in a popover, each with the number of tasks it
 * matches. Options of one facet are alternatives (a task in Todo or In progress); the facets narrow together (in Todo and assigned to me). Nothing chosen in a
 * facet means no narrowing by it. The trigger counts the facets that narrow, and "Clear filters" takes them all off, the search staying as it is.
 */
export function FilterPopover({
    filter,
    onChange,
    statuses,
    isOpen,
    onOpenChange,
    compact,
    labelClassName,
}: FilterPopoverProps) {
    const facets = facetCount(filter);
    const { source, project, taskList, labels } = useProjectState();
    const counts = useMemo(() => facetCounts(taskList), [taskList]);
    const selected = useMemo(
        () =>
            new Set([
                ...filter.statusIds.map(id => keyOf('status', id)),
                ...filter.assigneeIds.map(id => keyOf('assignee', id)),
                ...filter.labelIds.map(id => keyOf('label', id)),
            ]),
        [filter]
    );

    // Me first, then nobody, then the Space's other members: a local project has only the first two.
    const people = assigneeOptions(source, project.settings, true);
    const me = currentAssigneeId(source);
    const isMe = (person: (typeof people)[number]) => person.id === me;
    const assignees: Option[] = [
        ...people.filter(isMe),
        ...people.filter(person => person.id === UNASSIGNED_ID),
        ...people.filter(person => person.id !== UNASSIGNED_ID && !isMe(person)),
    ].map(person => ({
        key: keyOf('assignee', person.id),
        name: person.label,
        icon:
            person.kind === 'ai' ? (
                <Robot2 />
            ) : (
                <User className={person.id === UNASSIGNED_ID ? styles.nobody : undefined} />
            ),
        count: counts.assignees.get(person.id) ?? 0,
    }));

    const groups: { id: Facet; title: string; options: Option[] }[] = [
        {
            id: 'status',
            title: m.desktop_workspace_status(),
            options: statuses.map(status => ({
                key: keyOf('status', status.id),
                name: status.name,
                icon: <StatusIcon category={status.category} />,
                count: counts.statuses.get(status.id) ?? 0,
            })),
        },
        { id: 'assignee', title: m.desktop_workspace_assignee(), options: assignees },
        {
            id: 'label',
            title: m.desktop_workspace_labels(),
            options: labels.map(label => ({
                key: keyOf('label', label.id),
                name: label.name,
                icon: <LabelDot color={label.color} />,
                count: counts.labels.get(label.id) ?? 0,
            })),
        },
    ];

    const onSelectionChange = (keys: Selection) => {
        if (keys !== 'all') onChange(filterOf(keys, filter.query));
    };

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
            <Button
                variant="bordered"
                size="sm"
                iconOnly={compact}
                className={styles.trigger}
                aria-label={
                    facets > 0 ? m.desktop_workspace_active_filters({ count: facets }) : m.desktop_workspace_filter()
                }
                tooltip={commandTooltip(m.desktop_workspace_filter(), 'tasks.filter')}
                data-filter-trigger
            >
                <Sliders />
                {!compact && <span className={labelClassName}>{m.desktop_workspace_filter()}</span>}
                {facets > 0 && (
                    <span className={styles.count} data-compact={compact || undefined} aria-hidden>
                        {facets}
                    </span>
                )}
            </Button>
            <Popover placement="bottom end" width={264} spacing="xs" aria-label={m.desktop_workspace_filter_tasks()}>
                <PopoverScroll maxHeight="min(70vh, 40rem)">
                    <ListBox
                        aria-label={m.desktop_workspace_filter_tasks()}
                        size="sm"
                        autoFocus
                        selectionMode="multiple"
                        selectedKeys={selected}
                        onSelectionChange={onSelectionChange}
                        className={styles.list}
                    >
                        {groups
                            .filter(group => group.options.length > 0)
                            .map(group => (
                                <ListBoxSection key={group.id} id={group.id} aria-label={group.title}>
                                    <ListBoxHeader>{group.title}</ListBoxHeader>
                                    {group.options.map(option => (
                                        <ListBoxItem
                                            key={option.key}
                                            id={option.key}
                                            text={option.name}
                                            icon={<span className={styles.icon}>{option.icon}</span>}
                                            endAffix={
                                                <span className={styles.end}>
                                                    <span className={styles.matches}>{option.count}</span>
                                                    <Check
                                                        className={styles.check}
                                                        data-on={selected.has(option.key) || undefined}
                                                        aria-hidden
                                                    />
                                                </span>
                                            }
                                        />
                                    ))}
                                </ListBoxSection>
                            ))}
                    </ListBox>
                </PopoverScroll>
                {facets > 0 && (
                    <div className={styles.footer}>
                        <Button
                            variant="ghost"
                            size="sm"
                            className={styles.clear}
                            onPress={() => onChange({ ...NO_FILTER, query: filter.query })}
                        >
                            {m.desktop_task_clear_filters()}
                        </Button>
                    </div>
                )}
            </Popover>
        </PopoverTrigger>
    );
}
