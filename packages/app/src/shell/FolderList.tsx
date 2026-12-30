import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SortableList, type SortableListDropContext } from '@clowdy/components/SortableList';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Plus, Version } from '@clowdy/icons/14';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { useRemoteMode } from '../features/remote/useRemoteMode';
import { useOptionalRootStore } from '../stores';
import { openCloneRepository } from './CloneRepositoryForm';
import styles from './FolderList.module.css';
import { FolderRow } from './FolderRow';
import { folderChooser } from './folderChooser';

import type { GitCloneSpace } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { CloneJob } from './cloneJob';

export interface FolderListProps<T> {
    /** The folders in order: chats work in the first one unless they have another. */
    items: readonly T[];
    getKey: (item: T) => string;
    getPath: (item: T) => string;
    /** What stands in place of a folder's path: what it needs, for one that is not ready. */
    renderStatus?: (item: T) => ReactNode;
    /** Replaces the default folder icon for a row. */
    renderIcon?: (item: T) => ReactNode;
    /** Marks a row as hidden on the active device. */
    isHidden?: (item: T) => boolean;
    getSpaceFolderId?: (item: T) => string | undefined;
    /** The short name `folderNames` gives it among the folders: the row's title, and what a screen reader hears while it is dragged. */
    getName: (item: T) => string;
    /** Lines under a folder's path: what went wrong. */
    renderDetails?: (item: T) => ReactNode;
    /** What stands at the end of a folder's row in place of the Remove button, with what removes the folder when it can be removed. */
    renderActions?: (item: T, remove: (() => void) | undefined) => ReactNode;
    /**
     * Takes the folder out, and says whether it went: a promise for a change the daemon makes. Once the row is gone the focus moves to the
     * folder in its place, else the one above, else to what adds folders, so it does not fall out of the page. Absent: no row has Remove.
     */
    onRemove?: (item: T, index: number) => void | Promise<boolean>;
    canRemove?: (item: T) => boolean;
    /** The folders in the order the person dragged them to. Absent: the list does not drag. */
    onReorder?: (items: T[]) => void;
    canDrop?: (context: SortableListDropContext<T>) => boolean;
    /** The paths the person picked or typed. Absent: nothing can be added here. */
    onAdd?: (paths: string[]) => void;
    /**
     * Called with a clone as soon as it starts, for a list that shows the folder while it is made (`useDraftFolders`). Absent: the folder is added with `onAdd` once the clone has made it.
     */
    onClone?: (job: CloneJob) => void;
    /**
     * The daemon the list clones a repository with, so that Add from Git… sits beside Add folders…: the folder it makes goes to `onAdd` like one the person picked.
     * Absent: the list does not clone.
     */
    transport?: Transport;
    cloneSpace?: GitCloneSpace;
    /** What the user calls the device of `transport`, for the windows that ask for a folder or a repository. */
    deviceName?: string;
    isBusy?: boolean;
    /** What the card says while there are no folders. */
    empty?: ReactNode;
}

/**
 * The folders of a project in one card by default, in the Add project form: a row for each, a hairline between
 * them, dragged into another order by the whole row (a grip outside its edge would stick out of the card) and removed one by one, and Add
 * folders… as the last row, with Add from Git… beside it when the list has a daemon to clone with.
 */
export function FolderList<T>({
    items,
    getKey,
    getPath,
    renderStatus,
    renderIcon,
    isHidden,
    getSpaceFolderId,
    getName,
    renderDetails,
    renderActions,
    onRemove,
    canRemove,
    onReorder,
    canDrop,
    onAdd,
    onClone,
    transport,
    cloneSpace,
    deviceName,
    isBusy = false,
    empty,
}: FolderListProps<T>) {
    const card = useRef<HTMLDivElement>(null);
    // The place of a removed row, where the focus goes once the row is gone.
    const removedAt = useRef<number | null>(null);
    const keys = items.map(getKey).join('\n');

    useEffect(() => {
        const index = removedAt.current;

        if (isBusy || index === null) return;

        removedAt.current = null;

        const rows = card.current?.querySelectorAll('[data-folder-path]') ?? [];
        const row = rows[Math.min(index, rows.length - 1)];

        (
            row?.querySelector<HTMLElement>(':is([data-folder-remove], [data-folder-menu])') ??
            card.current?.querySelector<HTMLElement>('[data-folder-adder] :is(button, input)')
        )?.focus();
    }, [keys, isBusy]);

    const remove =
        onRemove &&
        ((item: T, index: number) => {
            if (isBusy) return;
            removedAt.current = index;
            void Promise.resolve(onRemove(item, index)).then(removed => {
                if (removed === false) removedAt.current = null;
            });
        });

    const row = (item: T, index: number) => {
        const removeRow = remove && (canRemove?.(item) ?? true) ? () => remove(item, index) : undefined;

        return (
            <FolderRow
                removeBusy={isBusy}
                name={getName(item)}
                path={getPath(item)}
                icon={renderIcon?.(item)}
                isHidden={isHidden?.(item)}
                status={renderStatus?.(item)}
                spaceFolderId={getSpaceFolderId?.(item)}
                onRemove={renderActions ? undefined : removeRow}
                actions={renderActions?.(item, removeRow)}
            >
                {renderDetails?.(item)}
            </FolderRow>
        );
    };

    const rows = onReorder ? (
        <SortableList
            aria-label={m.desktop_settings_copy_folders()}
            items={items as T[]}
            gap="sm"
            handle={false}
            className={`${styles.list} ${styles.draggable}`}
            getKey={getKey}
            getTextValue={getName}
            canDrop={context => !isBusy && (canDrop?.(context) ?? true)}
            onChange={onReorder}
        >
            {(item, { index }) => row(item, index)}
        </SortableList>
    ) : (
        <GridList
            className={styles.list}
            aria-label={m.desktop_settings_copy_folders()}
            keyboardNavigationBehavior="tab"
        >
            {items.map((item, index) => (
                <GridListItem key={getKey(item)} id={getKey(item)} textValue={getName(item)} className={styles.gridRow}>
                    {row(item, index)}
                </GridListItem>
            ))}
        </GridList>
    );

    if (items.length === 0 && !empty && !onAdd) return null;

    return (
        <div ref={card} className={styles.card} aria-busy={isBusy || undefined}>
            {items.length > 0
                ? rows
                : empty &&
                  (typeof empty === 'string' ? (
                      <Text variant="sm" color="secondary" align="center" className={styles.empty}>
                          {empty}
                      </Text>
                  ) : (
                      <div className={styles.empty}>{empty}</div>
                  ))}
            {onAdd && (
                <FolderAdder
                    onAdd={onAdd}
                    onClone={onClone}
                    transport={transport}
                    cloneSpace={cloneSpace}
                    deviceName={deviceName}
                />
            )}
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
 * field in a plain browser, which has no dialog that answers a path. Beside it Add from Git…, when the list has a daemon to clone
 * with: a repository from an address becomes a folder the list adds like a picked one.
 */
function FolderAdder({
    onAdd,
    onClone,
    transport,
    cloneSpace,
    deviceName,
}: {
    onAdd: (paths: string[]) => void;
    onClone?: (job: CloneJob) => void;
    transport?: Transport;
    cloneSpace?: GitCloneSpace;
    deviceName?: string;
}) {
    const [path, setPath] = useState('');
    const root = useOptionalRootStore();
    const { remote } = useRemoteMode(transport);
    const choose = folderChooser(transport, deviceName);
    const pickFolders = choose && (() => void choose().then(onAdd));
    const clone = transport && (
        <button
            type="button"
            className={styles.add}
            onClick={() =>
                openCloneRepository({
                    transport,
                    root,
                    deviceName,
                    space: cloneSpace,
                    onClone: onClone ?? (job => void job.result.then(made => made !== undefined && onAdd([made]))),
                })
            }
        >
            <Version />
            {m.desktop_settings_folder_add_git()}
        </button>
    );

    if (pickFolders) {
        return (
            <div className={styles.adders} data-folder-adder>
                <button type="button" className={styles.add} onClick={pickFolders}>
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
            {clone}
        </div>
    );
}
