import { Button } from '@clowdy/components/Button';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';
import { type FormEvent, useRef, useState } from 'react';

import { CloneProgress } from '../../../shell/CloneProgress';
import { FolderList } from '../../../shell/FolderList';
import { useDraftFolders } from '../../../shell/useDraftFolders';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { newMainMessage } from './projectView';
import styles from './SpaceFoldersDialog.module.css';

import type { Project } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

interface SpaceFoldersOptions {
    project: Project;
    transport: Transport;
    onSave: (paths: readonly string[], confirmRemoval: boolean) => Promise<boolean | void>;
}

/** The space menu and Settings open the same draft of the space's folder order. */
export function openSpaceFoldersDialog(options: SpaceFoldersOptions): void {
    const lifecycle = { active: true };
    const close = () => {
        lifecycle.active = false;
    };

    Modal.create({
        width: 460,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        ariaLabel: m.desktop_settings_edit_space_folders(),
        onCancel: close,
        onClose: close,
        component: <SpaceFoldersForm {...options} lifecycle={lifecycle} />,
    });
}

function SpaceFoldersForm({
    project,
    transport,
    onSave,
    lifecycle,
}: SpaceFoldersOptions & { lifecycle: { active: boolean } }) {
    const { modal } = useModalContext();
    const savedPaths = project.folders.map(folder => folder.path);
    const [error, setError] = useState<string>();
    const [pending, setPending] = useState(false);
    const saving = useRef(false);
    const draft = useDraftFolders({
        initialPaths: savedPaths,
        isOpen: () => lifecycle.active,
        onEdit: () => setError(undefined),
    });
    const names = folderNames(
        draft.folders.map(path => project.folders.find(folder => folder.path === path) ?? { path })
    );
    const changed =
        draft.folders.length !== savedPaths.length || draft.folders.some((path, index) => path !== savedPaths[index]);
    const [main] = draft.folders;
    const canSave = changed && main !== undefined && draft.jobs.length === 0;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!canSave || saving.current) return;

        saving.current = true;
        setPending(true);
        setError(undefined);
        modal.setDismissable(false);

        let saved = false;
        const save = async (confirmRemoval = false) => {
            saved = (await onSave(draft.folders, confirmRemoval)) !== false;
        };

        try {
            const mainChanged = main !== savedPaths[0];
            const removed = savedPaths.filter(path => !draft.folders.includes(path));
            const removesFolders = removed.length > 0;
            const canTrash = removesFolders && !isRemoteDaemon(transport) && window.desktop?.trashSpaceFolders;
            const removeName = folderNames(project.folders)[savedPaths.indexOf(removed[0]!)];
            if (canTrash) {
                await save(true);
            } else if (removesFolders || mainChanged) {
                await new Promise<void>(resolve => {
                    openConfirmModal(
                        {
                            title: removesFolders
                                ? removed.length === 1 && removeName
                                    ? m.desktop_remove_name({ name: removeName })
                                    : m.desktop_settings_confirm_folder_changes()
                                : m.desktop_make_name_the_main_folder({ name: names[0] ?? main }),
                            message: removesFolders
                                ? [
                                      mainChanged && `${m.desktop_settings_confirm_new_main({ main })}.`,
                                      m.desktop_settings_confirm_removed_folders({ main }),
                                  ]
                                      .filter(Boolean)
                                      .join(' ')
                                : newMainMessage(project.name, main),
                            confirmLabel: m.common_save(),
                            confirmColor: 'contrast',
                            initialFocus: 'cancel',
                            errorIn: 'dialog',
                            onConfirm: () => save(),
                        },
                        { onClose: () => resolve() }
                    );
                });
            } else {
                await save();
            }
        } catch (error) {
            setError(error instanceof Error ? error.message : m.common_something_went_wrong_please_try_again());
        } finally {
            saving.current = false;
            setPending(false);
            modal.setDismissable(true);
            if (saved) modal.cancel();
        }
    };

    return (
        <form className={styles.form} onSubmit={submit}>
            <Text variant="heading-3">{m.desktop_settings_edit_space_folders()}</Text>

            <div inert={pending}>
                <FolderList
                    items={draft.entries}
                    getKey={entry => entry.path}
                    getPath={entry => entry.path}
                    getName={entry => names[draft.folders.indexOf(entry.path)] ?? entry.name}
                    renderDetails={entry => entry.job && <CloneProgress job={entry.job} />}
                    onRemove={draft.entries.length > 1 || draft.jobs.length > 0 ? draft.remove : undefined}
                    onReorder={entries => draft.reorder(entries.map(entry => entry.path))}
                    onAdd={paths => {
                        if (!saving.current) draft.add(paths);
                    }}
                    onClone={draft.startClone}
                    transport={transport}
                    empty={m.desktop_settings_folder_choose_or_clone()}
                />
            </div>

            {error && (
                <Text color="danger" variant="sm" role="alert">
                    {error}
                </Text>
            )}
            <Button type="submit" color="contrast" fullWidth isDisabled={!canSave} isPending={pending}>
                {m.common_save()}
            </Button>
        </form>
    );
}
