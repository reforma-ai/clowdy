import { GridList, GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { InlineRetry, RESULT_ICONS, Section } from './DetailSections';
import { usePullRequestTitles } from './pullRequestTitles';
import styles from './ReferencesSection.module.css';
import { referenceView } from './referenceView';
import { isUrlReference, referenceKey, relativeOf } from './taskReferences';
import { outputRows } from './taskView';

import type { Artifact, ProjectFolder, TaskReference } from '@clowdy/protocol';
import type { ReactNode } from 'react';

export interface ReferencesSectionProps {
    /** The files, folders and links the task holds, in the order they were added. */
    references: readonly TaskReference[];
    /** Folders used to describe the reference. */
    folders: readonly ProjectFolder[];
    /** What the task's runs produced: its documents and builds are listed after the references, and cannot be removed. */
    artifacts?: readonly Artifact[];
    /** Reads the artifacts again. Given when their read failed and no other section of the panel says so. */
    onRetryArtifacts?: () => void;
    /** Opens a file or folder in the side panel, or a link in the browser. */
    onOpen: (reference: TaskReference) => void;
    /** Opens a document a run produced on the Files tab. */
    onOpenDoc: (path: string) => void;
    /** Takes a reference off the task. Absent when the list is only read. */
    onRemove?: (reference: TaskReference) => void;
    /** Shared file references are resolved on the current device when pressed. */
    resolvesSharedFolders?: boolean;
}

/** What a row draws, whichever kind of output it is. */
interface OutputRow {
    id: string;
    name: string;
    icon: ReactNode;
    description?: string;
    /** The whole path or address, or why the output does not open. */
    hint?: string;
    onOpen?: () => void;
    onRemove?: () => void;
}

/**
 * The task's outputs: the files, folders and links it holds, then the documents and builds its runs produced. A press opens one, and a reference has a button to take
 * it off. A space with several folders says which folder a path is in. Agents add outputs, so there is no Add, and a task with none has no section.
 */
export const ReferencesSection = observer(function ReferencesSection({
    references,
    folders,
    artifacts = [],
    onRetryArtifacts,
    onOpen,
    onOpenDoc,
    onRemove,
    resolvesSharedFolders = false,
}: ReferencesSectionProps) {
    const titleOf = usePullRequestTitles(references);
    const referenceRow = (reference: TaskReference): OutputRow => {
        const { opens, ...view } = referenceView(reference, folders, titleOf);

        return {
            ...view,
            id: referenceKey(reference),
            ...(!opens && resolvesSharedFolders && !isUrlReference(reference) && { hint: relativeOf(reference) }),
            onOpen:
                opens || (resolvesSharedFolders && !isUrlReference(reference)) ? () => onOpen(reference) : undefined,
            onRemove: onRemove && (() => onRemove(reference)),
        };
    };

    const rows: OutputRow[] = [
        ...references.map(referenceRow),
        ...outputRows(artifacts).map(({ id, kind, title, meta, docPath }) => {
            const Icon = RESULT_ICONS[kind];

            return {
                id: `artifact:${id}`,
                name: title,
                description: docPath ?? meta,
                icon: <Icon aria-hidden="true" />,
                hint: docPath ?? meta,
                onOpen: docPath ? () => onOpenDoc(docPath) : undefined,
            };
        }),
    ];

    if (rows.length === 0 && !onRetryArtifacts) return null;

    return (
        <Section title={m.desktop_workspace_outputs()} count={rows.length}>
            {rows.length > 0 && (
                <GridList aria-label={m.desktop_workspace_outputs()} className={styles.list}>
                    {rows.map(({ id, name, icon, description, hint, onOpen: open, onRemove: remove }) => (
                        <GridListItem
                            key={id}
                            id={id}
                            textValue={name}
                            icon={icon}
                            description={description}
                            onAction={open}
                            endAffix={
                                remove && (
                                    <RowControls>
                                        <RowActionButton
                                            icon={<Close />}
                                            label={m.desktop_remove_reference_named({ name })}
                                            onPress={remove}
                                        />
                                    </RowControls>
                                )
                            }
                        >
                            <span title={hint} data-reference-name>
                                {name}
                            </span>
                        </GridListItem>
                    ))}
                </GridList>
            )}
            {onRetryArtifacts && <InlineRetry message={m.desktop_task_outputs_failed()} onRetry={onRetryArtifacts} />}
        </Section>
    );
});
