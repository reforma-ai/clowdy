import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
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
    canOpen?: boolean;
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
    canOpen = true,
}: ReferencesSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const names = folderNames(folders);
    const isFull = references.length >= MAX_TASK_REFERENCES;
    const [folderId, setFolderId] = useState<string>();
    const [path, setPath] = useState('');
    const chosenFolder = folders.find(folder => folder.id === folderId) ?? folders[0];
    const trimmed = path.trim();
    const validPath =
        trimmed !== '' &&
        !trimmed.startsWith('/') &&
        !trimmed.includes('\\') &&
        !trimmed.includes(':') &&
        !trimmed.split('/').some(part => part === '..' || part === '.');
    const addPortable = () => {
        if (!chosenFolder || !validPath) return;
        onAdd({ folderId: chosenFolder.id, path: trimmed });
        setPath('');
        setAnchor(null);
    };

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
                                {index === -1 || !canOpen ? (
                                    <span
                                        className={`${styles.open} ${styles.gone}`}
                                        title={
                                            index === -1
                                                ? 'Its folder is no longer in the space'
                                                : 'File unavailable on this computer'
                                        }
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
                        isDisabled={isFull || (!canOpen && folders.length === 0)}
                        disabledReason={`A task holds at most ${MAX_TASK_REFERENCES} files and folders`}
                        onPress={() => setAnchor(trigger.current)}
                    >
                        <Plus />
                        Add file or folder
                    </Button>
                </div>
            )}

            {anchor && !canOpen && (
                <div className={styles.list}>
                    <Select
                        aria-label="Folder"
                        selectedKey={chosenFolder?.id}
                        items={folders.map((folder, index) => ({ id: folder.id, label: names[index] }))}
                        onSelectionChange={(key: unknown) => setFolderId(String(key))}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} />}
                    </Select>
                    <Input
                        type="text"
                        aria-label="Relative path"
                        placeholder="Relative path"
                        value={path}
                        onChange={setPath}
                    />
                    <Button size="sm" isDisabled={!chosenFolder || !validPath} onPress={addPortable}>
                        Add reference
                    </Button>
                </div>
            )}
            {anchor && canOpen && (
                <ReferencePicker anchor={anchor} taken={references} onPick={onAdd} onClose={() => setAnchor(null)} />
            )}
        </Section>
    );
}
