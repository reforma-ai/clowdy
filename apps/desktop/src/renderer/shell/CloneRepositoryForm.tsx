import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { type FormEvent, type RefObject, useEffect, useRef, useState } from 'react';

import { isRemoteDaemon, nativeFolderDialog } from '../features/remote/useRemoteMode';
import { tildePath } from '../shared/displayPath';
import { homeFolder } from '../shared/homeFolder';
import { openBrowseFolderDialog } from './BrowseFolderDialog';
import styles from './CloneRepositoryForm.module.css';
import { type CloneFailure, CloneJob, reasonOf } from './cloneJob';

import type { GitCloneTarget } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

export interface CloneRepositoryProps {
    transport: Transport;
    /**
     * Called with the clone as soon as it has started, and the window is gone: it runs on its own (`CloneJob`) and the list the window was opened from shows it, and adds its folder
     * once it is made, whatever has become of the list meanwhile.
     */
    onClone: (job: CloneJob) => void;
}

/**
 * "Clone repository…": a small window over whatever opened it, the Add project form or Settings, which stays where it is behind it. No `title` option: the heading is drawn in the form, as
 * `openAddProject` does, and the window's own close button floats at the corner. It takes no `RootStore`: a window made by `Modal.create` has no React context, so the daemon is passed in.
 */
export function openCloneRepository(props: CloneRepositoryProps): void {
    Modal.create({
        width: 460,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        component: <CloneRepositoryForm {...props} />,
    });
}

/** How long the address and the folder rest before the daemon is asked where the clone would go. */
const TARGET_DELAY_MS = 250;

/** What the daemon answered for an address and a folder, and for which: an answer for an older pair is not shown as the answer for this one. */
interface TargetAnswer {
    key: string;
    /** The folder was one the person chose, not the default folder: the words of the answer depend on it. */
    chosen: boolean;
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
export function targetParts(
    target: GitCloneTarget & { path: string },
    home: string | undefined = homeFolder.path
): {
    head: string;
    name: string;
    inside: boolean;
} {
    const path = tildePath(target.path, home);
    const inside = comparable(target.path) !== comparable(target.folder);
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));

    return inside && cut >= 0
        ? { head: path.slice(0, cut + 1), name: path.slice(cut + 1), inside }
        : { head: '', name: path, inside };
}

/**
 * "Clone repository…": an address, the folder it goes to, and the whole path the repository will end up in, which the dialog asks the daemon for as the address and the folder change
 * (`getGitCloneTarget`) and never guesses: a folder that is empty or new becomes the repository itself, a folder that holds files gets the repository in a folder of its own inside,
 * and the line says which. Clone closes the dialog and runs with a cancellable progress notification.
 */
export function CloneRepositoryForm({ transport, onClone }: CloneRepositoryProps) {
    const home = homeFolder.forTransport(transport);
    const { modal } = useModalContext();
    const [url, setUrl] = useState('');
    const [folder, setFolder] = useState('');
    const [answer, setAnswer] = useState<TargetAnswer>();
    // The default folder as the daemon last named it, which says where an unchosen folder is while the address changes.
    const [known, setKnown] = useState<string>();
    const [kept, setKept] = useState<KeptFailure>();
    const asked = useRef<string>(undefined);
    const starting = useRef(false);
    const chooseButton = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const choose = nativeFolderDialog(transport);
    const address = url.trim();
    const chosen = folder.trim();
    const inputs = `${address}\n${chosen}`;
    const key = inputs;
    // What the card shows is the daemon's latest answer, dimmed while it is for an older address or folder; only an answer for these ones can be cloned to.
    const current = answer?.key === key ? answer : undefined;
    const path = current?.target?.path;
    const canClone = path !== undefined && !current?.target?.blocked;
    const failure = kept?.inputs === inputs ? kept : undefined;

    // Where the clone would go for this address and folder. A newer pair drops the request of the older one, whatever it answers.
    useEffect(() => {
        const controller = new AbortController();
        const ask = () =>
            transport.getGitCloneTarget(address, chosen || undefined, controller.signal).then(
                found => {
                    if (controller.signal.aborted) return;

                    setAnswer({ key, chosen: chosen !== '', target: found });

                    if (!chosen) setKnown(found.folder);
                },
                (error: unknown) => {
                    if (!controller.signal.aborted)
                        setAnswer({ key, chosen: chosen !== '', error: reasonOf(error).message });
                }
            );
        // The first answer names the default folder, which the form shows before anything is typed, and one asked again for the same address and folder is not waited for either.
        const timer = setTimeout(ask, asked.current === undefined || asked.current === inputs ? 0 : TARGET_DELAY_MS);

        asked.current = inputs;

        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [transport, key, inputs, address, chosen]);

    const clone = () => {
        if (!canClone || !path || starting.current) return;

        starting.current = true;
        // The window goes at once: the clone is a job of its own, with its notification, and the list that asked for it shows it.
        onClone(new CloneJob(transport, { url: address, path }));
        modal.cancel();
    };

    const submit = (event: FormEvent) => {
        event.preventDefault();
        clone();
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

    return (
        <form className={styles.form} onSubmit={submit}>
            <Text variant="heading-3">{m.desktop_settings_copy_clone_repository()}</Text>

            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_address()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_repository_address()}
                    value={url}
                    onChange={setUrl}
                    placeholder="https://github.com/owner/repo.git"
                    autoFocus
                />
            </FormField>

            <FolderChoice
                chosen={chosen}
                typed={folder}
                shown={known}
                home={home}
                isLocked={false}
                onPick={pick}
                onType={setFolder}
                onReset={() => {
                    setFolder('');
                    // The button that said so is gone with the folder: the focus goes where the folder is chosen.
                    chooseButton.current?.focus();
                }}
                chooseRef={chooseButton}
            />

            <SaveTo answer={answer} home={home} isStale={current === undefined} />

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

            <div className={styles.actions}>
                <Button type="submit" color="contrast" fullWidth isDisabled={!canClone}>
                    {m.desktop_settings_clone_submit()}
                </Button>
            </div>
        </form>
    );
}

interface FolderChoiceProps {
    /** The folder the person chose or typed, without the spaces around it; empty for the daemon's projects folder. */
    chosen: string;
    /** What is in the folder field as it was typed: a space at its end is a space the person is still typing past. */
    typed: string;
    /** The default folder as the daemon last named it. */
    shown: string | undefined;
    home?: string;
    isLocked: boolean;
    /** Opens the system dialog; absent in a plain browser, which has a field instead. */
    onPick?: () => void;
    onType: (folder: string) => void;
    onReset: () => void;
    chooseRef: RefObject<HTMLButtonElement | HTMLAnchorElement | null>;
}

/**
 * The folder the repository goes to, which the person may choose: with the system dialog in the desktop app, in a field in a plain browser. With none chosen it is the
 * projects folder, which the line says in so many words.
 */
function FolderChoice({ chosen, typed, shown, home, isLocked, onPick, onType, onReset, chooseRef }: FolderChoiceProps) {
    const where = chosen || shown;

    if (!onPick) {
        return (
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_folder()}</FormField.Label>
                <FormField.Description>
                    {m.desktop_settings_copy_left_empty_the_clowdy_default_folder_is_used()}
                </FormField.Description>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_folder()}
                    value={typed}
                    onChange={onType}
                    placeholder={shown ? tildePath(shown, home) : '/Users/you/code'}
                    isDisabled={isLocked}
                />
            </FormField>
        );
    }

    return (
        <div className={styles.field}>
            <Text variant="heading-5">{m.desktop_settings_copy_folder()}</Text>
            <div className={styles.folder}>
                <div className={styles.where}>
                    <Text variant="sm" color="secondary">
                        {chosen ? m.desktop_settings_folder_chosen() : m.desktop_settings_folder_default()}
                    </Text>
                    {where ? (
                        <Text variant="sm" className={styles.value} title={where}>
                            {tildePath(where, home)}
                        </Text>
                    ) : (
                        <Text variant="sm" color="secondary">
                            …
                        </Text>
                    )}
                </div>
                <div className={styles.buttons}>
                    {chosen && (
                        <Button variant="ghost" size="sm" isDisabled={isLocked} onPress={onReset}>
                            {m.desktop_settings_folder_use_default()}
                        </Button>
                    )}
                    <Button ref={chooseRef} variant="bordered" size="sm" isDisabled={isLocked} onPress={onPick}>
                        {m.desktop_settings_copy_choose_folder()}
                    </Button>
                </div>
            </div>
        </div>
    );
}

interface SaveToProps {
    /** The daemon's latest answer, which may be for an older address or folder (`isStale`); nothing before the first one. */
    answer?: TargetAnswer;
    /** The address or the folder changed and the daemon has not answered yet: what shows is the answer to the one before. */
    isStale: boolean;
}

/**
 * The whole path the repository will be cloned into, and in words which of the two cases it is: the folder itself, or a new folder inside it. The path is written in full (the home folder as
 * `~`, never shortened in the middle): it is what the person decides by. The default folder is where repositories go, so a repository there always gets a folder of its own, and the words
 * do not claim the folder has files, which the daemon did not say. A refused target says why in the danger colour, with the path when there is one.
 */
function SaveTo({ answer, home, isStale }: SaveToProps & { home?: string }) {
    const target = answer?.target;
    const path = target?.path;
    const parts = target && path ? targetParts({ ...target, path }, home) : undefined;

    return (
        <div className={styles.target} aria-live="polite" aria-busy={isStale} data-stale={isStale || undefined}>
            <Text variant="heading-5">{m.desktop_settings_copy_save_to()}</Text>
            {answer?.error ? (
                <Text variant="sm" color="danger">
                    {answer.error}
                </Text>
            ) : (
                <>
                    {parts && (
                        <Text className={styles.path} title={path}>
                            <span className={styles.head}>{parts.head}</span>
                            <span className={styles.name} data-inside={parts.inside || undefined}>
                                {parts.name}
                            </span>
                        </Text>
                    )}
                    {target?.blocked ? (
                        <Text variant="sm" color="danger">
                            {target.blocked}
                        </Text>
                    ) : parts?.inside ? (
                        <Text variant="sm" color="secondary">
                            {answer?.chosen
                                ? m.desktop_settings_clone_folder_nonempty({ name: parts.name })
                                : m.desktop_settings_clone_default_subfolder({ name: parts.name })}
                        </Text>
                    ) : parts ? (
                        <Text variant="sm" color="secondary">
                            {answer?.chosen
                                ? m.desktop_settings_clone_folder_empty()
                                : m.desktop_settings_clone_default_empty()}
                        </Text>
                    ) : (
                        <Text variant="sm" color="secondary">
                            {m.desktop_settings_folder_enter_repository()}
                        </Text>
                    )}
                </>
            )}
        </div>
    );
}
