import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { Close, Plus } from '@clowdy/icons/14';
import { folderNames, MAX_TASK_REFERENCES } from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { None, Section } from './DetailSections';
import { ReferencePicker } from './ReferencePicker';
import styles from './ReferencesSection.module.css';
import { isFolderReference, referenceDirectory, referenceName, relativeOf } from './taskReferences';

import type { ProjectFolder, TaskReference } from '@clowdy/protocol';

export interface ReferencesSectionProps {
    /** The files and folders the task points at, in the order they were added. */
    references: readonly TaskReference[];
    /** The folders of the space: a reference to a folder it no longer has is shown dimmed and does not open. */
    folders: readonly ProjectFolder[];
    /** Opens a reference in the side panel. */
    onOpen: (reference: TaskReference) => void;
    /** Adds a file or folder the person chose; the owner leaves out one the task has already. */
    onAdd: (reference: TaskReference) => void;
    onRemove: (reference: TaskReference) => void;
    /** The list is only read: a task that is archived has no Add and no Remove. */
    isReadOnly?: boolean;
}

/**
 * The files and folders the task points at: an icon, the name, the folders above it dimmed, and a button to take it off; a press opens it in the side panel. A space with
 * several folders says which folder a path is in. A button below opens a picker to add one.
 */
export function ReferencesSection({
    references,
    folders,
    onOpen,
    onAdd,
    onRemove,
    isReadOnly = false,
}: ReferencesSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const names = folderNames(folders);
    const isFull = references.length >= MAX_TASK_REFERENCES;

    return (
        <Section title="References" count={references.length}>
            {references.length === 0 && <None>No files or documents linked yet</None>}

            {references.length > 0 && (
                <div className={styles.list}>
                    {references.map(reference => {
                        const index = folders.findIndex(folder => folder.id === reference.folderId);
                        // A space with one folder has nothing to tell apart; with several, the path starts with the folder's name.
                        const place = folders.length > 1 && index !== -1 ? `${names[index]}/` : '';
                        const name = referenceName(reference);
                        const content = (
                            <>
                                <span aria-hidden className={styles.icon}>
                                    <FileIcon
                                        path={relativeOf(reference)}
                                        kind={isFolderReference(reference) ? 'directory' : 'file'}
                                    />
                                </span>
                                <span className={styles.name}>{name}</span>
                                <span className={styles.directory}>{`${place}${referenceDirectory(reference)}`}</span>
                            </>
                        );

                        return (
                            <div key={`${reference.folderId}:${reference.path}`} className={styles.row}>
                                {index === -1 ? (
                                    <span
                                        className={`${styles.open} ${styles.gone}`}
                                        title="Its folder is no longer in the space"
                                    >
                                        {content}
                                    </span>
                                ) : (
                                    <button
                                        type="button"
                                        className={styles.open}
                                        title={`${place}${relativeOf(reference)}`}
                                        onClick={() => onOpen(reference)}
                                    >
                                        {content}
                                    </button>
                                )}
                                {!isReadOnly && (
                                    <Button
                                        iconOnly
                                        size="xs"
                                        variant="filling"
                                        className={styles.remove}
                                        aria-label={`Remove reference ${name}`}
                                        onPress={() => onRemove(reference)}
                                    >
                                        <Close />
                                    </Button>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}

            {!isReadOnly && (
                <div className={styles.action}>
                    <Button
                        ref={trigger}
                        variant="bordered"
                        size="sm"
                        aria-label="Add file or folder"
                        isDisabled={isFull}
                        disabledReason={`A task holds at most ${MAX_TASK_REFERENCES} files and folders`}
                        onPress={() => setAnchor(trigger.current)}
                    >
                        <Plus />
                        Add file or folder
                    </Button>
                </div>
            )}

            {anchor && (
                <ReferencePicker anchor={anchor} taken={references} onPick={onAdd} onClose={() => setAnchor(null)} />
            )}
        </Section>
    );
}
