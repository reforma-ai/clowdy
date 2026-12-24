import { FileIcon } from '@clowdy/components/FileIcon';
import { GridList, GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Close, MergeInto } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';

import { InlineRetry, RESULT_ICONS, Section } from './DetailSections';
import styles from './ReferencesSection.module.css';
import {
    isFolderReference,
    isUrlReference,
    linkView,
    referenceDirectory,
    referenceKey,
    referenceName,
    relativeOf,
} from './taskReferences';
import { outputRows } from './taskView';

import type { Artifact, ProjectFolder, TaskReference } from '@clowdy/protocol';
import type { ReactNode } from 'react';

export interface ReferencesSectionProps {
    /** The files, folders and links the task holds, in the order they were added. */
    references: readonly TaskReference[];
    /** The folders of the space: a reference to a folder it no longer has is shown dimmed and does not open. */
    folders: readonly ProjectFolder[];
    /** What the task's runs produced: its documents and builds are listed after the references, and cannot be removed. */
    artifacts?: readonly Artifact[];
    /** Reads the artifacts again. Given when their read failed and no other section of the panel says so. */
    onRetryArtifacts?: () => void;
    /** Opens a file or folder in the side panel, or a link in the browser. */
    onOpen: (reference: TaskReference) => void;
    /** Opens a document a run produced on the Docs tab. */
    onOpenDoc: (path: string) => void;
    /** Takes a reference off the task. Absent when the list is only read. */
    onRemove?: (reference: TaskReference) => void;
    /** Whether files and folders open here. Links always do. */
    canOpenFiles?: boolean;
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
export function ReferencesSection({
    references,
    folders,
    artifacts = [],
    onRetryArtifacts,
    onOpen,
    onOpenDoc,
    onRemove,
    canOpenFiles = true,
}: ReferencesSectionProps) {
    const names = folderNames(folders);

    const referenceRow = (reference: TaskReference): OutputRow => {
        const base = { id: referenceKey(reference), onRemove: onRemove && (() => onRemove(reference)) };

        if (isUrlReference(reference)) {
            const { href, isPullRequest, name, description } = linkView(reference);

            return {
                ...base,
                name,
                description,
                icon: isPullRequest ? <MergeInto aria-hidden="true" /> : <ArrowUpRight aria-hidden="true" />,
                hint: href ?? m.desktop_output_link_unavailable(),
                onOpen: href ? () => onOpen(reference) : undefined,
            };
        }

        const index = folders.findIndex(folder => folder.id === reference.folderId);
        // A space with one folder has nothing to tell apart; with several, the path starts with the folder's name.
        const place = folders.length > 1 && index !== -1 ? `${names[index]}/` : '';
        const relative = relativeOf(reference);

        return {
            ...base,
            name: referenceName(reference),
            description: `${place}${referenceDirectory(reference)}`,
            icon: <FileIcon path={relative} kind={isFolderReference(reference) ? 'directory' : 'file'} />,
            hint: index === -1 ? m.desktop_reference_folder_gone() : `${place}${relative}`,
            onOpen: index !== -1 && canOpenFiles ? () => onOpen(reference) : undefined,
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
}
