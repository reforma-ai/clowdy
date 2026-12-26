import { MarkdownEditor } from '@clowdy/components/MarkdownEditor';
import * as m from '@clowdy/i18n/messages';
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react';

import { useProjectState } from '../../stores';
import { AssigneeProperty } from './AssigneeProperty';
import { DependenciesProperty } from './DependenciesProperty';
import { LabelsProperty } from './LabelsProperty';
import { ParentProperty } from './ParentProperty';
import { EstimateProperty, PriorityProperty } from './PriorityProperty';
import { PropertyPills } from './PropertyPill';
import { StatusProperty } from './StatusProperty';
import styles from './TaskComposer.module.css';
import { parentCandidates } from './taskTree';
import { dependencyCandidates } from './taskView';

import type { TaskDraft } from './taskDraft';

/** The properties a composer offers, in the order its pills stand. */
export type DraftField = 'status' | 'priority' | 'assignee' | 'estimate' | 'labels' | 'parent' | 'dependencies';

export const ALL_DRAFT_FIELDS: readonly DraftField[] = [
    'status',
    'priority',
    'assignee',
    'estimate',
    'labels',
    'parent',
    'dependencies',
];

export interface TaskComposerProps {
    draft: TaskDraft;
    onChange: (draft: TaskDraft) => void;
    /** The pills it shows, in this order. */
    fields: readonly DraftField[];
    /** `dialog` is the New task window's body, with a large title; `card` is the smaller plate a sub-task is written in. */
    variant: 'dialog' | 'card';
    /** Changes each time the draft is emptied for the next task: the description starts over and the title takes the keyboard again. */
    generation?: number;
    /** `Cmd+Enter` (`Ctrl+Enter`) anywhere in the composer, outside a composer inside it. */
    onSubmit: () => void;
    /** `Escape` in the composer, outside its popovers. Without it Escape goes on to the window. */
    onCancel?: () => void;
    /** Between the pills and the foot: the sub-tasks of the New task window. */
    children?: ReactNode;
    /** The row under it all: the buttons that act on the draft. */
    foot: ReactNode;
    'aria-label': string;
}

/**
 * A task being written: a large borderless title, the description as Markdown with its formatting over a selection, and the row of property pills, which hold the
 * draft and send nothing. The New task window and the sub-task card are this with their own foot.
 */
export function TaskComposer({
    draft,
    onChange,
    fields,
    variant,
    generation = 0,
    onSubmit,
    onCancel,
    children,
    foot,
    'aria-label': ariaLabel,
}: TaskComposerProps) {
    const frame = useRef<HTMLDivElement>(null);
    const title = useRef<HTMLInputElement>(null);
    const set = (changes: Partial<TaskDraft>) => onChange({ ...draft, ...changes });

    // The title takes the keyboard when the composer opens and when it is emptied for the next task.
    useEffect(() => {
        title.current?.focus();
    }, [generation]);

    // In the capture phase, before the editor's own keys: Cmd+Enter is a line break to it.
    const onKeyDownCapture = (event: KeyboardEvent) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;

        const target = event.target as Element;

        // A key in a popover of a pill comes through the React tree but is not the composer's; nor is one in a composer inside this one.
        if (!event.currentTarget.contains(target) || target.closest('[data-task-composer]') !== event.currentTarget)
            return;

        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            onSubmit();
        } else if (event.key === 'Escape' && onCancel) {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
        }
    };

    // Enter in the title goes on to the description, as a new line would.
    const onTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;

        event.preventDefault();
        frame.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
    };

    return (
        <div
            ref={frame}
            role="group"
            aria-label={ariaLabel}
            className={styles.composer}
            data-variant={variant}
            data-task-composer=""
            onKeyDownCapture={onKeyDownCapture}
        >
            <input
                ref={title}
                type="text"
                className={styles.title}
                aria-label={m.desktop_workspace_title()}
                placeholder={m.desktop_workspace_task_title()}
                value={draft.title}
                onChange={event => set({ title: event.target.value })}
                onKeyDown={onTitleKeyDown}
            />
            <MarkdownEditor
                key={generation}
                className={styles.description}
                toolbar="floating"
                placeholder={m.desktop_workspace_add_description()}
                aria-label={m.desktop_workspace_description()}
                value={draft.description}
                onChange={description => set({ description })}
            />
            {variant === 'card' ? (
                <>
                    <div className={styles.controls}>
                        <DraftPills draft={draft} fields={fields} onChange={set} />
                        <div className={styles.foot}>{foot}</div>
                    </div>
                    {children}
                </>
            ) : (
                <>
                    <DraftPills draft={draft} fields={fields} onChange={set} />
                    {children}
                    <div className={styles.foot}>{foot}</div>
                </>
            )}
        </div>
    );
}

/** The pills of a draft: each changes the draft, and nothing is sent. */
function DraftPills({
    draft,
    fields,
    onChange,
}: {
    draft: TaskDraft;
    fields: readonly DraftField[];
    onChange: (changes: Partial<TaskDraft>) => void;
}) {
    const project = useProjectState();
    const { source } = project;
    const parentId = draft.parentId ?? undefined;

    const pill = (field: DraftField) => {
        switch (field) {
            case 'status':
                return (
                    draft.statusId !== undefined && (
                        <StatusProperty
                            key={field}
                            statusId={draft.statusId}
                            statuses={project.statuses}
                            onChange={statusId => onChange({ statusId })}
                        />
                    )
                );
            case 'priority':
                return (
                    <PriorityProperty
                        key={field}
                        priority={draft.priority}
                        onChange={priority => onChange({ priority: priority ?? undefined })}
                    />
                );
            case 'assignee':
                return (
                    <AssigneeProperty
                        key={field}
                        task={{ assigneeUserId: draft.assigneeUserId ?? undefined }}
                        source={source}
                        settings={project.project.settings}
                        onChange={async assigneeUserId => {
                            onChange({ assigneeUserId });

                            return true;
                        }}
                    />
                );
            case 'estimate':
                return (
                    <EstimateProperty
                        key={field}
                        estimate={draft.estimate}
                        onChange={estimate => onChange({ estimate: estimate ?? undefined })}
                    />
                );
            case 'labels':
                return (
                    <LabelsProperty
                        key={field}
                        task={{ labelIds: draft.labelIds }}
                        onChange={labelIds => onChange({ labelIds })}
                        canAdminister={source?.supports('labelAdmin') ?? true}
                    />
                );
            case 'parent':
                return (
                    <ParentProperty
                        key={field}
                        task={{ parentId }}
                        parent={parentId === undefined ? undefined : project.tasks.get(parentId)}
                        // A new task moves no tree: only the depth of a candidate counts.
                        candidates={parentCandidates(project.taskList)}
                        statuses={project.statuses}
                        onChange={next => onChange({ parentId: next })}
                    />
                );
            case 'dependencies':
                return (
                    <DependenciesProperty
                        key={field}
                        ids={draft.dependsOn}
                        tasks={project.tasks}
                        statuses={project.statuses}
                        candidates={dependencyCandidates(project.taskList, { taken: draft.dependsOn })}
                        onAdd={id => onChange({ dependsOn: [...draft.dependsOn, id] })}
                        onRemove={id => onChange({ dependsOn: draft.dependsOn.filter(candidate => candidate !== id) })}
                    />
                );
        }
    };

    return <PropertyPills>{fields.map(pill)}</PropertyPills>;
}
