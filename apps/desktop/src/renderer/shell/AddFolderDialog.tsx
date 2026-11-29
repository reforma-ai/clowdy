import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import { useRef, useState } from 'react';

import { nativeFolderDialog, useRemoteMode } from '../features/remote/useRemoteMode';
import styles from './AddFolderDialog.module.css';
import { openCloneRepository } from './CloneRepositoryForm';

import type { Transport } from '../daemon/transport';

export function openAddFolderDialog(transport: Transport, onAdd: (paths: string[]) => void): void {
    const lifecycle = { active: true };
    Modal.create({
        width: 400,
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
        component: <AddFolderDialog transport={transport} onAdd={onAdd} lifecycle={lifecycle} />,
    });
}

function AddFolderDialog({
    transport,
    onAdd,
    lifecycle,
}: {
    transport: Transport;
    onAdd: (paths: string[]) => void;
    lifecycle: { active: boolean };
}) {
    const { modal } = useModalContext();
    const [path, setPath] = useState('');
    // On a remote environment the folder is on the server, which the system's dialog cannot show: the path is typed from the start.
    const { remote, environmentName } = useRemoteMode();
    const [enterPath, setEnterPath] = useState(remote);
    const [pending, setPending] = useState(false);
    const busy = useRef(false);
    const choose = nativeFolderDialog();
    const addPath = () => {
        const trimmed = path.trim();
        if (!trimmed) return;
        const normalized = /^([a-z]:)?[\\/]+$/i.test(trimmed) ? trimmed : trimmed.replace(/[\\/]+$/, '');
        onAdd([normalized]);
        modal.cancel();
    };

    return (
        <div className={styles.dialog}>
            <Text variant="heading-3">Add to space</Text>
            {remote && (
                <Text variant="sm" color="secondary">
                    {`The folder is on ${environmentName}, so type its path there`}
                </Text>
            )}
            {enterPath ? (
                <div className={styles.path}>
                    <Input
                        type="text"
                        autoFocus
                        aria-label={remote ? `Folder path on ${environmentName}` : 'Folder path'}
                        value={path}
                        onChange={setPath}
                        placeholder={remote ? '/home/you/code/my-app' : '/Users/you/code/my-app'}
                        onKeyDown={event => {
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                addPath();
                            }
                        }}
                    />
                    <Button variant="bordered" isDisabled={!path.trim()} onPress={addPath}>
                        Add folder
                    </Button>
                </div>
            ) : (
                <Button
                    variant="bordered"
                    fullWidth
                    isDisabled={pending}
                    onPress={() => {
                        if (!choose) {
                            setEnterPath(true);
                            return;
                        }
                        if (busy.current) return;
                        busy.current = true;
                        setPending(true);
                        void choose().then(
                            paths => {
                                if (!lifecycle.active) return;
                                busy.current = false;
                                setPending(false);
                                if (paths.length) {
                                    onAdd(paths);
                                    modal.cancel();
                                }
                            },
                            () => {
                                if (!lifecycle.active) return;
                                busy.current = false;
                                setPending(false);
                            }
                        );
                    }}
                >
                    Choose folder on computer
                </Button>
            )}
            <Button
                variant="bordered"
                fullWidth
                isDisabled={pending}
                onPress={() => {
                    if (busy.current) return;
                    busy.current = true;
                    setPending(true);
                    lifecycle.active = false;
                    void modal.close(false).then(() => openCloneRepository({ transport, onAdd }));
                }}
            >
                Clone Git repository
            </Button>
        </div>
    );
}
