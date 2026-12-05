import { Button } from '@clowdy/components/Button';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import { type FormEvent, useId, useState } from 'react';

import styles from './AddFolderDialog.module.css';
import { FolderList } from './FolderList';
import { folderEntries, withFolders } from './folderPaths';

import type { Transport } from '../daemon/transport';

/**
 * "Add to space": the folders to add to a space that exists, in the form of Add space without its name: a list the person fills with Add folders… (several at once) or Clone repository…,
 * and one button that hands the whole list to `onAdd`. Nothing reaches the space until then. It takes the daemon and no `RootStore`: a window made by `Modal.create` has no React context.
 * 460px wide and drawn with its own heading and the window's close button at the corner, as `openAddProject` is.
 */
export function openAddFolderDialog(transport: Transport, onAdd: (paths: string[]) => void): void {
    const lifecycle = { active: true };
    Modal.create({
        width: 460,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        ariaLabel: 'Add to space',
        onCancel: () => {
            lifecycle.active = false;
        },
        onClose: () => {
            lifecycle.active = false;
        },
        component: <AddFolderForm transport={transport} onAdd={onAdd} lifecycle={lifecycle} />,
    });
}

function AddFolderForm({
    transport,
    onAdd,
    lifecycle,
}: {
    transport: Transport;
    onAdd: (paths: string[]) => void;
    /** Whether the window is still there: a folder picked after it was dismissed is not wanted, and a clone that ends after it goes to the space itself. */
    lifecycle: { active: boolean };
}) {
    const { modal } = useModalContext();
    const foldersId = useId();
    const [folders, setFolders] = useState<string[]>([]);

    const submit = (event: FormEvent) => {
        event.preventDefault();

        if (folders.length === 0) return;

        lifecycle.active = false;
        onAdd(folders);
        modal.cancel();
    };

    return (
        <form className={styles.form} onSubmit={submit}>
            <Text variant="heading-3">Add to space</Text>

            <div className={styles.field} role="group" aria-labelledby={foldersId}>
                <Text id={foldersId} variant="heading-5">
                    Folders
                </Text>
                <FolderList
                    items={folderEntries(folders)}
                    getKey={entry => entry.path}
                    getPath={entry => entry.path}
                    getName={entry => entry.name}
                    onRemove={entry => setFolders(current => current.filter(path => path !== entry.path))}
                    onAdd={added => {
                        if (lifecycle.active) setFolders(current => withFolders(current, added));
                    }}
                    // A clone takes as long as it takes: when the window is gone by then, the folder it made goes to the space as the window would have sent it.
                    onCloned={added =>
                        lifecycle.active ? setFolders(current => withFolders(current, added)) : onAdd(added)
                    }
                    transport={transport}
                    markMain={false}
                    empty="Choose folders or clone a repository"
                />
            </div>

            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button type="submit" color="primary" fullWidth isDisabled={folders.length === 0}>
                Add to space
            </Button>
        </form>
    );
}
