import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import * as m from '@clowdy/i18n/messages';
import { Close, Plus } from '@clowdy/icons/14';
import { folderNames, MAX_TASK_REFERENCES } from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { Section } from './DetailSections';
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

    // Nothing linked and nothing to add: the section has nothing to say.
    if (isReadOnly && references.length === 0) return null;

    return (
        <Section title={m.desktop_workspace_references()} count={references.length}>
            {references.length > 0 && (
                <GridList aria-label={m.desktop_workspace_references()} className={styles.list}>
                    {references.map(reference => {
                        const index = folders.findIndex(folder => folder.id === reference.folderId);
                        // A space with one folder has nothing to tell apart; with several, the path starts with the folder's name.
                        const place = folders.length > 1 && index !== -1 ? `${names[index]}/` : '';
                        const name = referenceName(reference);
                        return (
                            <GridListItem
                                key={`${reference.folderId}:${reference.path}`}
                                id={`${reference.folderId}:${reference.path}`}
                                textValue={name}
                                icon={
                                    <FileIcon
                                        path={relativeOf(reference)}
                                        kind={isFolderReference(reference) ? 'directory' : 'file'}
                                    />
                                }
                                description={`${place}${referenceDirectory(reference)}`}
                                onAction={index !== -1 && canOpen ? () => onOpen(reference) : undefined}
                                endAffix={
                                    !isReadOnly && (
                                        <RowControls>
                                            <RowActionButton
                                                icon={<Close />}
                                                label={m.desktop_remove_reference_named({ name })}
                                                onPress={() => onRemove(reference)}
                                            />
                                        </RowControls>
                                    )
                                }
                            >
                                <span
                                    title={
                                        index === -1
                                            ? m.desktop_reference_folder_gone()
                                            : `${place}${relativeOf(reference)}`
                                    }
                                    data-reference-name
                                >
                                    {name}
                                </span>
                            </GridListItem>
                        );
                    })}
                </GridList>
            )}

            {!isReadOnly && (
                <Button
                    ref={trigger}
                    variant="transparent"
                    size="sm"
                    className={styles.add}
                    aria-label={m.desktop_workspace_add_file_or_folder()}
                    isDisabled={isFull || (!canOpen && folders.length === 0)}
                    disabledReason={`A task holds at most ${MAX_TASK_REFERENCES} files and folders`}
                    onPress={() => setAnchor(trigger.current)}
                >
                    <Plus />
                    {m.desktop_workspace_add_file_or_folder()}
                </Button>
            )}

            {anchor && !canOpen && (
                <div className={styles.list}>
                    <Select
                        aria-label={m.desktop_workspace_folder()}
                        selectedKey={chosenFolder?.id}
                        items={folders.map((folder, index) => ({ id: folder.id, label: names[index] }))}
                        onSelectionChange={(key: unknown) => setFolderId(String(key))}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} />}
                    </Select>
                    <Input
                        type="text"
                        aria-label={m.desktop_workspace_relative_path()}
                        placeholder={m.desktop_workspace_relative_path()}
                        value={path}
                        onChange={setPath}
                    />
                    <Button size="sm" isDisabled={!chosenFolder || !validPath} onPress={addPortable}>
                        {m.desktop_task_add_reference()}
                    </Button>
                </div>
            )}
            {anchor && canOpen && (
                <ReferencePicker anchor={anchor} taken={references} onPick={onAdd} onClose={() => setAnchor(null)} />
            )}
        </Section>
    );
}
