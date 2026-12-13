import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList, type SortableListDropContext } from '@clowdy/components/SortableList';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Folder, Plus, Version } from '@clowdy/icons/14';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { nativeFolderDialog, useRemoteMode } from '../features/remote/useRemoteMode';
import { openAddFolderDialog } from './AddFolderDialog';
import { openBrowseFolderDialog } from './BrowseFolderDialog';
import { openCloneRepository } from './CloneRepositoryForm';
import styles from './FolderList.module.css';
import { FolderRow } from './FolderRow';

import type { Transport } from '../daemon/transport';
import type { CloneJob } from './cloneJob';

export interface FolderListProps<T> {
    /** The folders in order: the first is the main one, marked Main where the list can hold more than one. */
    items: readonly T[];
    getKey: (item: T) => string;
    getPath: (item: T) => string;
    /** The short name `folderNames` gives it among the folders: the row's title, and what a screen reader hears while it is dragged. */
    getName: (item: T) => string;
    /** Lines under a folder's path: a warning. */
    renderDetails?: (item: T) => ReactNode;
    /** Buttons at the end of a folder's row, before Remove: Open in GitHub. */
    renderActions?: (item: T) => ReactNode;
    /**
     * Takes the folder out, and says whether it went: a promise for a change the daemon makes. Once the row is gone the focus moves to the
     * folder in its place, else the one above, else to what adds folders, so it does not fall out of the page. Absent: no row has Remove.
     */
    onRemove?: (item: T, index: number) => void | Promise<boolean>;
    isRemoveDisabled?: (item: T) => boolean;
    /** The folders in the order the person dragged them to. Absent: the list does not drag. */
    onReorder?: (items: T[]) => void;
    canDrop?: (context: SortableListDropContext<T>) => boolean;
    /** The paths the person picked or typed. Absent: nothing can be added here. */
    onAdd?: (paths: string[]) => void;
    /**
     * Called with a clone as soon as it starts, for a list that shows the folder while it is made (`useDraftFolders`). Absent: the folder is added with `onAdd` once the clone has made it.
     */
    onClone?: (job: CloneJob) => void;
    /** Whether the first folder carries the Main mark. Off where the list is only what is about to be added to a project that has a main folder already. */
    markMain?: boolean;
    /**
     * The daemon the list clones a repository with, so that Clone repository… sits beside Add folders…: the folder it makes goes to `onAdd` like one the person picked.
     * Absent: the list does not clone.
     */
    transport?: Transport;
    useAddDialog?: boolean;
    /** Separate cards with outside drag grips, for the space detail page. */
    separateCards?: boolean;
    /** What the card says while there are no folders. */
    empty?: ReactNode;
}

/**
 * The folders of a project in one card by default, in the Add project form: a row for each, a hairline between
 * them, dragged into another order by the whole row (a grip outside its edge would stick out of the card) and removed one by one, and Add
 * folders… as the last row, with Clone repository… under it when the list has a daemon to clone with. Settings can opt into separate cards instead.
 */
export function FolderList<T>({
    items,
    getKey,
    getPath,
    getName,
    renderDetails,
    renderActions,
    onRemove,
    isRemoveDisabled,
    onReorder,
    canDrop,
    onAdd,
    onClone,
    markMain = true,
    transport,
    useAddDialog,
    separateCards = false,
    empty,
}: FolderListProps<T>) {
    const card = useRef<HTMLDivElement>(null);
    // The place of a removed row, where the focus goes once the row is gone.
    const removedAt = useRef<number | null>(null);
    const keys = items.map(getKey).join('\n');

    useEffect(() => {
        const index = removedAt.current;

        if (index === null) return;

        removedAt.current = null;

        const rows = card.current?.querySelectorAll('[data-folder-path]') ?? [];
        const row = rows[Math.min(index, rows.length - 1)];

        (
            row?.querySelector<HTMLElement>('[data-folder-remove]') ??
            card.current?.querySelector<HTMLElement>('[data-folder-adder] :is(button, input)')
        )?.focus();
    }, [keys]);

    const remove =
        onRemove &&
        ((item: T, index: number) => {
            removedAt.current = index;
            void Promise.resolve(onRemove(item, index)).then(removed => {
                if (removed === false) removedAt.current = null;
            });
        });

    const row = (item: T, index: number) => (
        <FolderRow
            separateCard={separateCards}
            name={getName(item)}
            path={getPath(item)}
            isMain={markMain && index === 0 && (onAdd !== undefined || items.length > 1)}
            onRemove={remove && (() => remove(item, index))}
            isRemoveDisabled={isRemoveDisabled?.(item)}
            actions={renderActions?.(item)}
        >
            {renderDetails?.(item)}
        </FolderRow>
    );

    const rows = onReorder ? (
        <SortableList
            aria-label={m.desktop_settings_copy_folders()}
            items={items as T[]}
            gap={separateCards ? 'md' : 'sm'}
            handle={separateCards}
            getDragHandleOptions={separateCards ? () => ({ variant: 'surface', edgeOffset: '10' }) : undefined}
            className={separateCards ? undefined : `${styles.list} ${styles.draggable}`}
            getKey={getKey}
            getTextValue={getName}
            canDrop={canDrop}
            onChange={onReorder}
        >
            {(item, { index }) => row(item, index)}
        </SortableList>
    ) : (
        <div className={separateCards ? styles.cards : styles.list}>
            {items.map((item, index) => (
                <div key={getKey(item)}>{row(item, index)}</div>
            ))}
        </div>
    );

    return (
        <div ref={card} className={separateCards ? styles.cards : styles.card}>
            {items.length > 0
                ? rows
                : empty && (
                      <Text variant="sm" color="secondary" align="center" className={styles.empty}>
                          {empty}
                      </Text>
                  )}
            {onAdd &&
                (useAddDialog && transport ? (
                    separateCards ? (
                        <SettingsLayout.ListActions data-folder-adder>
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                onPress={() => openAddFolderDialog(transport, onAdd)}
                            >
                                <Plus /> {m.desktop_settings_folder_add_to_space()}
                            </Button>
                        </SettingsLayout.ListActions>
                    ) : (
                        <div data-folder-adder>
                            <button
                                type="button"
                                className={styles.add}
                                onClick={() => openAddFolderDialog(transport, onAdd)}
                            >
                                <Plus /> {m.desktop_settings_folder_add_to_space()}
                            </button>
                        </div>
                    )
                ) : (
                    <FolderAdder onAdd={onAdd} onClone={onClone} transport={transport} />
                ))}
        </div>
    );
}

/** A path typed by hand, without the separators a copy from a terminal may leave at its end. A root (`/`, `C:\`) stays as it is. */
function typedPath(text: string): string {
    const path = text.trim();

    return /^([a-z]:)?[\\/]+$/i.test(path) ? path : path.replace(/[\\/]+$/, '');
}

/**
 * Adds folders: the system dialog in the desktop app, where several can be chosen at once and which can be opened again for more; a path
 * field in a plain browser, which has no dialog that answers a path. Beside it Clone repository…, when the list has a daemon to clone
 * with: a repository from an address becomes a folder the list adds like a picked one.
 */
function FolderAdder({
    onAdd,
    onClone,
    transport,
}: {
    onAdd: (paths: string[]) => void;
    onClone?: (job: CloneJob) => void;
    transport?: Transport;
}) {
    const [path, setPath] = useState('');
    // The system's dialog picks a folder of this computer, so for a daemon on a server the path is typed, or the repository is cloned there.
    const { remote } = useRemoteMode(transport);
    const choose = nativeFolderDialog(transport);
    const clone = transport && (
        <button
            type="button"
            className={styles.add}
            aria-label={m.desktop_settings_copy_clone_repository()}
            onClick={() =>
                openCloneRepository({
                    transport,
                    onClone: onClone ?? (job => void job.result.then(made => made !== undefined && onAdd([made]))),
                })
            }
        >
            <Version />
            {m.desktop_settings_folder_clone()}
        </button>
    );

    if (choose) {
        return (
            <div className={styles.adders} data-folder-adder>
                <button
                    type="button"
                    className={styles.add} // A dialog that fails to open is a dialog that was closed: nothing is added.
                    onClick={() => void choose().then(onAdd, () => undefined)}
                >
                    <Plus />
                    {m.desktop_settings_folder_add_folders()}
                </button>
                {clone}
            </div>
        );
    }

    const add = () => {
        if (!typedPath(path)) return;

        onAdd([typedPath(path)]);
        setPath('');
    };

    return (
        <div data-folder-adder>
            <div className={styles.path}>
                <Input
                    type="text"
                    aria-label={remote ? m.desktop_settings_folder_remote_path() : m.desktop_settings_folder_path()}
                    value={path}
                    onChange={setPath}
                    placeholder={remote ? '/home/you/code/my-app' : '/Users/you/code/my-app'}
                    onKeyDown={event => {
                        // Enter adds what is typed instead of sending a form around it; with the field empty a form is sent as usual.
                        if (event.key === 'Enter' && typedPath(path)) {
                            event.preventDefault();
                            add();
                        }
                    }}
                />
                <Button variant="bordered" isDisabled={!typedPath(path)} onPress={add}>
                    {m.desktop_settings_folder_add()}
                </Button>
            </div>
            {remote && transport?.listDirectories && (
                <button type="button" className={styles.add} onClick={() => openBrowseFolderDialog(transport, onAdd)}>
                    <Folder />
                    {m.desktop_settings_folder_browse_remote()}
                </button>
            )}
            {clone}
        </div>
    );
}
