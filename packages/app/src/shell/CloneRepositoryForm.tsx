import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { useEffect, useId, useRef, useState } from 'react';

import { isRemoteDaemon, nativeFolderDialog } from '../features/remote/useRemoteMode';
import { tildePath } from '../shared/displayPath';
import { homeFolder } from '../shared/homeFolder';
import { type RootStore, RootStoreProvider, useOptionalRootStore } from '../stores';
import { openBrowseFolderDialog } from './BrowseFolderDialog';
import styles from './CloneRepositoryForm.module.css';
import { type CloneFailure, CloneJob, reasonOf } from './cloneJob';

import type { GitCloneTarget } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

export interface CloneRepositoryProps {
    transport: Transport;
    root?: RootStore | null;
    deviceName?: string;
    /**
     * Called with the clone as soon as it has started, and the window is gone: it runs on its own (`CloneJob`) and the list the window was opened from shows it, and adds its folder
     * once it is made, whatever has become of the list meanwhile.
     */
    onClone: (job: CloneJob) => void;
    /** The folder the repository goes back into, for one that is gone from the disk. Absent: the user chooses where it goes. */
    destination?: string;
}

/** Opens the clone form over the folder list that requested it. */
export function openCloneRepository(props: CloneRepositoryProps): void {
    const content = <CloneRepositoryForm {...props} />;
    Modal.create({
        width: 460,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: false,
        handle: false,
        component: props.root ? <RootStoreProvider value={props.root}>{content}</RootStoreProvider> : content,
    });
}

/** How long the address and the folder rest before the daemon is asked where the clone would go. */
const TARGET_DELAY_MS = 250;

/** What the daemon answered for an address and a folder. A new address can keep the last path while the folder stays the same. */
interface TargetAnswer {
    key: string;
    folder: string;
    target?: GitCloneTarget;
    error?: string;
}

/** A failure belongs to the address and the folder it came with: once either changes it no longer describes them, and it goes. */
type KeptFailure = { inputs: string } & (CloneFailure | { chooseOneFolder: true });

/** A path without the separators at its end, and on Windows (a drive letter) without the difference of letter case: two paths of one folder compare equal. */
function comparable(path: string): string {
    const bare = /^([a-z]:)?[\\/]+$/i.test(path) ? path : path.replace(/[\\/]+$/, '');

    return /^[a-z]:/i.test(bare) ? bare.toLowerCase() : bare;
}

/** The folder the repository lands in, split for the line that shows it: the part the person already has, and the last name when the repository gets a folder of its own. */
function targetParts(
    destination: string,
    folder: string,
    home?: string
): {
    head: string;
    name: string;
    inside: boolean;
} {
    const path = tildePath(destination, home);
    const inside = comparable(destination) !== comparable(folder);
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));

    return inside && cut >= 0
        ? { head: path.slice(0, cut + 1), name: path.slice(cut + 1), inside }
        : { head: '', name: path, inside };
}

/**
 * The destination follows the daemon's answer for the repository URL and folder. Clone closes the dialog and runs with a cancellable progress notification.
 */
export function CloneRepositoryForm({
    transport,
    root: givenRoot,
    deviceName,
    onClone,
    destination,
}: CloneRepositoryProps) {
    const home = homeFolder.forTransport(transport);
    const root = useOptionalRootStore() ?? givenRoot;
    const { modal } = useModalContext();
    const [url, setUrl] = useState('');
    const [folder, setFolder] = useState(destination ?? '');
    const [answer, setAnswer] = useState<TargetAnswer>();
    // The default folder as the daemon last named it, which says where an unchosen folder is while the address changes.
    const [known, setKnown] = useState<string>();
    const [kept, setKept] = useState<KeptFailure>();
    const asked = useRef<string>(undefined);
    const starting = useRef(false);
    const browseButton = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const folderInput = useRef<HTMLInputElement>(null);
    const destinationLabel = useId();
    const choose = nativeFolderDialog(transport);
    const address = url.trim();
    const chosen = folder.trim();
    const inputs = `${address}\n${chosen}`;
    const current = answer?.key === inputs ? answer : undefined;
    const target = current?.target;
    const path = target?.path && (destination ?? target.path);
    const canClone = path !== undefined && !target?.blocked;
    const failure = kept?.inputs === inputs ? kept : undefined;

    // Where the clone would go for this address and folder. A newer pair drops the request of the older one, whatever it answers.
    useEffect(() => {
        const controller = new AbortController();
        const ask = () =>
            transport.getGitCloneTarget(address, chosen || undefined, controller.signal).then(
                found => {
                    if (controller.signal.aborted) return;

                    setAnswer({ key: inputs, folder: chosen, target: found });

                    if (!chosen) setKnown(found.folder);
                },
                (error: unknown) => {
                    if (!controller.signal.aborted)
                        setAnswer({ key: inputs, folder: chosen, error: reasonOf(error).message });
                }
            );
        // The first answer names the default folder, which the form shows before anything is typed, and one asked again for the same address and folder is not waited for either.
        const timer = setTimeout(ask, asked.current === undefined || asked.current === inputs ? 0 : TARGET_DELAY_MS);

        asked.current = inputs;

        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [transport, inputs, address, chosen]);

    const clone = () => {
        if (!canClone || !path || starting.current) return;

        starting.current = true;
        // The window goes at once: the clone is a job of its own, with its notification, and the list that asked for it shows it.
        const startJob = () =>
            onClone(new CloneJob(transport, { url: address, path }, { root, deviceName, onRetry: startJob }));
        startJob();
        modal.cancel();
    };

    // A dialog that fails to open is a dialog that was closed: the folder stays as it was. A repository goes to one folder, and the dialog may hand back several.
    const applyPicked = ([picked, ...more]: string[]) => {
        if (more.length > 0) setKept({ inputs, chooseOneFolder: true });
        else if (picked) setFolder(picked);
    };
    const pick = choose
        ? () => void choose().then(applyPicked, () => undefined)
        : isRemoteDaemon(transport) && transport?.listDirectories
          ? () => openBrowseFolderDialog(transport, applyPicked)
          : undefined;
    const reset = () => {
        setFolder('');
        (browseButton.current ?? folderInput.current)?.focus();
    };

    const preview = address && answer?.folder === chosen ? answer.target : undefined;
    const previewPath = preview?.path && (destination ?? preview.path);
    const parts = preview && previewPath ? targetParts(previewPath, preview.folder, home) : undefined;
    const base = target?.folder ?? (chosen || known);
    const pathText = parts ? (
        <>
            {parts.head}
            {parts.inside ? <strong>{parts.name}</strong> : parts.name}
        </>
    ) : base ? (
        tildePath(base, home)
    ) : (
        '…'
    );
    const problem =
        current?.error ??
        target?.blocked ??
        (current && address && !path ? m.desktop_settings_clone_invalid_url() : '');
    const showTypedPreview = !pick && !destination && previewPath && comparable(previewPath) !== comparable(chosen);

    return (
        <DialogLayout
            title={m.desktop_settings_copy_clone_repository()}
            onSubmit={clone}
            actions={
                <>
                    <Button variant="bordered" onPress={() => modal.cancel()}>
                        {m.common_cancel()}
                    </Button>
                    <Button type="submit" color="contrast" isDisabled={!canClone}>
                        {m.desktop_settings_clone_submit()}
                    </Button>
                </>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_repository_address()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_repository_address()}
                    value={url}
                    onChange={setUrl}
                    placeholder="https://github.com/owner/repo.git"
                    autoFocus
                />
            </FormField>

            <div className={styles.field} role="group" aria-labelledby={destinationLabel}>
                <div className={styles.fieldHeader}>
                    <Text variant="heading-5" id={destinationLabel}>
                        {m.desktop_settings_clone_to()}
                    </Text>
                    {chosen && !destination && (
                        <Button variant="inline" size="sm" onPress={reset}>
                            {m.desktop_settings_folder_use_default()}
                        </Button>
                    )}
                </div>
                {pick || destination ? (
                    <div className={styles.destinationRow}>
                        <div className={styles.destination} aria-live="polite" aria-busy={!current}>
                            <Folder aria-hidden className={styles.folderIcon} />
                            <Text className={styles.path} title={previewPath ?? base}>
                                {pathText}
                            </Text>
                        </div>
                        {!destination && (
                            <Button ref={browseButton} variant="bordered" onPress={pick}>
                                {m.desktop_settings_clone_browse()}
                            </Button>
                        )}
                    </div>
                ) : (
                    <Input
                        type="text"
                        aria-label={m.desktop_settings_clone_to()}
                        value={folder}
                        onChange={setFolder}
                        inputRef={folderInput}
                        placeholder={known ? tildePath(known, home) : '/Users/you/code'}
                    />
                )}
                <div className={styles.feedback} aria-live="polite">
                    {showTypedPreview && (
                        <Text className={styles.path} title={previewPath} aria-busy={!current}>
                            {pathText}
                        </Text>
                    )}
                    {problem ? (
                        <Text variant="sm" color="danger">
                            {problem}
                        </Text>
                    ) : current && parts?.inside ? (
                        <Text variant="sm" color="secondary">
                            {m.desktop_settings_clone_subfolder_hint()}
                        </Text>
                    ) : null}
                </div>
            </div>

            {failure && (
                <div className={styles.failure} role="alert">
                    <Text color="danger">
                        {'chooseOneFolder' in failure ? m.desktop_settings_folder_choose_one() : failure.message}
                    </Text>
                    {'hint' in failure && failure.hint && (
                        <Text variant="sm" color="secondary">
                            {failure.hint}
                        </Text>
                    )}
                </div>
            )}
        </DialogLayout>
    );
}
