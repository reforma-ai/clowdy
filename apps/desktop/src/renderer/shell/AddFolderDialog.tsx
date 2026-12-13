import { Button } from '@clowdy/components/Button';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { type FormEvent } from 'react';

import styles from './AddFolderDialog.module.css';
import { CloneProgress } from './CloneProgress';
import { FolderList } from './FolderList';
import { useDraftFolders } from './useDraftFolders';

import type { Transport } from '../daemon/transport';

/**
 * m.desktop_settings_copy_add_to_space(): the folders to add to a space that exists, in the form of Add space without its name: a list the person fills with Add folders… (several at once) or Clone repository…,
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
        ariaLabel: m.desktop_settings_copy_add_to_space(),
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
    // A clone takes as long as it takes: when the window is gone by then, the folder it made goes to the space as the window would have sent it.
    const draft = useDraftFolders({ isOpen: () => lifecycle.active, onLate: folder => onAdd([folder]) });

    const submit = (event: FormEvent) => {
        event.preventDefault();

        if (draft.folders.length === 0) return;

        // The folders that are there go now; each one a clone is still making goes by itself when it is made, so the window does not wait for it.
        lifecycle.active = false;

        if (draft.ready.length > 0) onAdd(draft.ready);

        modal.cancel();
    };

    return (
        <form className={styles.form} onSubmit={submit}>
            <Text variant="heading-3">{m.desktop_settings_copy_add_to_space()}</Text>

            <div role="group" aria-label={m.desktop_settings_copy_folders()}>
                <FolderList
                    items={draft.entries}
                    getKey={entry => entry.path}
                    getPath={entry => entry.path}
                    getName={entry => entry.name}
                    renderDetails={entry => entry.job && <CloneProgress job={entry.job} />}
                    onRemove={draft.remove}
                    onAdd={draft.add}
                    onClone={draft.startClone}
                    transport={transport}
                    markMain={false}
                    empty={m.desktop_settings_folder_choose_or_clone()}
                />
            </div>

            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button type="submit" color="contrast" fullWidth isDisabled={draft.folders.length === 0}>
                {m.desktop_settings_copy_add_to_space()}
            </Button>
        </form>
    );
}
