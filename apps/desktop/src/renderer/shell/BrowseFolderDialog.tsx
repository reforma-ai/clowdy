import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { ArrowUp, Folder, Home } from '@clowdy/icons/14';
import { type FormEvent, useCallback, useEffect, useState } from 'react';

import styles from './BrowseFolderDialog.module.css';

import type { DirectoryListing } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/** Opens a modal to browse and pick a folder on a remote daemon. */
export function openBrowseFolderDialog(transport: Transport, onAdd: (paths: string[]) => void): void {
    Modal.create({
        width: 480,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        ariaLabel: 'Choose remote folder',
        component: <BrowseFolderForm transport={transport} onAdd={onAdd} />,
    });
}

function BrowseFolderForm({ transport, onAdd }: { transport: Transport; onAdd: (paths: string[]) => void }) {
    const { modal } = useModalContext();
    const [listing, setListing] = useState<DirectoryListing>();
    const [pathInput, setPathInput] = useState('');
    const [selectedPath, setSelectedPath] = useState<string>();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const load = useCallback(
        async (targetPath?: string) => {
            if (!transport.listDirectories) return;
            setLoading(true);
            setError('');
            try {
                const next = await transport.listDirectories(targetPath);
                setListing(next);
                setPathInput(next.path);
                setSelectedPath(undefined);
            } catch (err) {
                setError(err instanceof Error ? err.message : 'Couldn’t read remote folders');
            } finally {
                setLoading(false);
            }
        },
        [transport]
    );

    useEffect(() => {
        void load();
    }, [load]);

    const go = (event: FormEvent) => {
        event.preventDefault();
        const trimmed = pathInput.trim();
        if (trimmed) void load(trimmed);
    };

    const chosen = selectedPath ?? listing?.path;

    const submit = () => {
        if (!chosen) return;
        onAdd([chosen]);
        modal.cancel();
    };

    return (
        <div className={styles.dialog}>
            <Text variant="heading-3">Choose remote folder</Text>

            <form className={styles.toolbar} onSubmit={go}>
                <Button
                    type="button"
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Parent folder"
                    tooltip="Parent folder"
                    isDisabled={loading || !listing?.parent}
                    onPress={() => listing?.parent && void load(listing.parent)}
                >
                    <ArrowUp />
                </Button>
                <Button
                    type="button"
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Home folder"
                    tooltip="Home folder"
                    isDisabled={loading || !listing?.home || listing.path === listing.home}
                    onPress={() => listing?.home && void load(listing.home)}
                >
                    <Home />
                </Button>
                <Input
                    type="text"
                    className={styles.pathField}
                    aria-label="Current remote path"
                    value={pathInput}
                    onChange={setPathInput}
                    placeholder="/home/user"
                />
                <Button type="submit" variant="bordered" size="sm" isDisabled={loading || !pathInput.trim()}>
                    Open
                </Button>
            </form>

            {error && (
                <Text color="danger" role="alert">
                    {error}
                </Text>
            )}

            <div className={styles.listCard}>
                {loading && !listing ? (
                    <div className={styles.empty}>
                        <Spinner size="sm" />
                    </div>
                ) : listing && listing.entries.length > 0 ? (
                    <ListBox
                        aria-label="Remote folders"
                        selectionMode="single"
                        selectedKeys={selectedPath ? [selectedPath] : []}
                        onSelectionChange={keys => {
                            if (keys === 'all') return;
                            const first = [...keys][0];
                            setSelectedPath(first !== undefined ? String(first) : undefined);
                        }}
                        onAction={key => void load(String(key))}
                    >
                        {listing.entries.map(entry => (
                            <ListBoxItem key={entry.path} id={entry.path} text={entry.name} icon={<Folder />} />
                        ))}
                    </ListBox>
                ) : (
                    <Text className={styles.empty} variant="sm" color="secondary">
                        No subfolders here
                    </Text>
                )}
            </div>

            <div className={styles.footer}>
                <Text variant="sm" color="secondary" truncate>
                    {chosen ?? ''}
                </Text>
                <Button type="button" color="contrast" isDisabled={!chosen} onPress={submit}>
                    {selectedPath ? 'Choose selected folder' : 'Choose this folder'}
                </Button>
            </div>
        </div>
    );
}
