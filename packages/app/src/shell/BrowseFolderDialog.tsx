import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowUp, Folder, Home } from '@clowdy/icons/14';
import { type FormEvent, useCallback, useEffect, useState } from 'react';

import { displayError } from '../shared/i18nDaemon';
import styles from './BrowseFolderDialog.module.css';

import type { DirectoryListing } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/** Asks for a folder of the daemon's device in a list of its folders. Resolves to nothing when the window is closed. */
export function browseFolders(transport: Transport, deviceName?: string): Promise<string[]> {
    const title = deviceName
        ? m.desktop_browse_folder_title_on_device({ device: deviceName })
        : m.desktop_browse_folder_title();
    return new Promise(resolve => {
        Modal.create({
            width: 480,
            shadow: true,
            clickOut: true,
            closeOnEscape: true,
            closeButton: true,
            handle: false,
            ariaLabel: title,
            onClose: () => resolve([]),
            component: <BrowseFolderForm transport={transport} title={title} onPick={resolve} />,
        });
    });
}

function BrowseFolderForm({
    transport,
    title,
    onPick,
}: {
    transport: Transport;
    title: string;
    onPick: (paths: string[]) => void;
}) {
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
                setError(err instanceof Error ? displayError(err) : m.desktop_browse_folder_read_failed());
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

    // A device that cannot list its folders still takes a path the user types.
    const chosen = selectedPath ?? (error ? pathInput.trim() || undefined : listing?.path);

    const submit = () => {
        if (!chosen) return;
        onPick([chosen]);
        modal.cancel();
    };

    return (
        <div className={styles.dialog}>
            <Text variant="heading-3">{title}</Text>

            <form className={styles.toolbar} onSubmit={go}>
                <Button
                    type="button"
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_settings_copy_parent_folder()}
                    tooltip={m.desktop_settings_copy_parent_folder()}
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
                    aria-label={m.desktop_settings_copy_home_folder()}
                    tooltip={m.desktop_settings_copy_home_folder()}
                    isDisabled={loading || !listing?.home || listing.path === listing.home}
                    onPress={() => listing?.home && void load(listing.home)}
                >
                    <Home />
                </Button>
                <Input
                    type="text"
                    className={styles.pathField}
                    aria-label={m.desktop_settings_copy_current_remote_path()}
                    value={pathInput}
                    onChange={setPathInput}
                    placeholder="/home/user"
                />
                <Button type="submit" variant="bordered" size="sm" isDisabled={loading || !pathInput.trim()}>
                    {m.desktop_settings_copy_open()}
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
                        aria-label={m.desktop_settings_copy_remote_folders()}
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
                        {m.desktop_settings_folder_browse_empty()}
                    </Text>
                )}
            </div>

            <div className={styles.footer}>
                <Text variant="sm" color="secondary" truncate>
                    {chosen ?? ''}
                </Text>
                <Button type="button" color="contrast" isDisabled={!chosen} onPress={submit}>
                    {selectedPath ? m.desktop_browse_folder_choose_selected() : m.desktop_browse_folder_choose_this()}
                </Button>
            </div>
        </div>
    );
}
