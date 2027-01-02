import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { PathText } from '@clowdy/components/PathText';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { DiffView } from '@clowdy/file-manager/react';
import * as m from '@clowdy/i18n/messages';
import { Archive, AttentionCircle } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import styles from './BranchStash.module.css';
import { stashFiles } from './BranchStashes';
import { CARD_TEXT } from './cardView';
import { DiffEmptyState } from './DiffEmptyState';
import { useBranchStashes } from './useBranchSwitch';

import type { GitFileSides, GitManagedStash } from '@clowdy/protocol';
import type { BranchStashes, StashFailure, StashFile } from './BranchStashes';
import type { PlaceFacts } from './gitFacts';

/** How many files a stash holds, in words. */
const filesWord = (count: number) => m.common_file_count({ count });

export async function saveStashChanges(stashes: BranchStashes, paths?: readonly string[]): Promise<void> {
    const head = stashes.saveHead;
    if (!head || !(paths ? stashes.canSaveSelection : stashes.canSave)) return;
    const outcome = await stashes.save(head.name, head.commit, paths);
    if (!outcome.ok) {
        toast.error({
            title: m.desktop_git_stash_changes_failed(),
            message: outcome.failure.hint
                ? `${outcome.failure.message}. ${outcome.failure.hint}`
                : outcome.failure.message,
        });
    }
}

/**
 * The current branch's stash or the action to save one. The list follows each refresh of the place, including branch switches and changes made by an agent.
 */
export const BranchStashEntry = observer(function BranchStashEntry({
    facts,
    branch,
}: {
    facts: PlaceFacts;
    branch: string;
}) {
    const stashes = useBranchStashes(facts);
    const { generation } = facts;

    useEffect(() => {
        void generation;
        void stashes.load();
    }, [stashes, generation]);

    const stash = stashes.of(branch);

    if (!stash) {
        const head = stashes.saveHead;
        if (!head || head.name !== branch) return null;
        const saving = stashes.running === 'save';

        return (
            <div className={styles.save}>
                <Button
                    size="sm"
                    fullWidth
                    isPending={saving}
                    isDisabled={facts.switching || (!saving && (stashes.loading || stashes.running !== undefined))}
                    onPress={() => void saveStashChanges(stashes)}
                >
                    <Archive aria-hidden="true" />
                    {m.desktop_git_stash_changes()}
                </Button>
            </div>
        );
    }

    return (
        <div className={styles.entry}>
            <ListBox
                aria-label={m.desktop_workspace_stash()}
                size="sm"
                onAction={() => openBranchStash(stashes, branch)}
            >
                <ListBoxItem
                    id="stash"
                    text={m.desktop_git_stashed_changes()}
                    icon={<Archive aria-hidden="true" />}
                    description={m.desktop_stash_saved_on({ branch })}
                    stacked
                />
            </ListBox>
        </div>
    );
});

/** Opens the stash of a branch: its files and their diff, Restore, and Delete stash with a confirmation. */
type StashPermissions = { restore: () => boolean; remove: () => boolean };
const nativePermissions: StashPermissions = { restore: () => true, remove: () => true };

export function openBranchStash(stashes: BranchStashes, branch: string, permissions = nativePermissions): void {
    openFormDialog({
        width: 720,
        ariaLabel: m.desktop_stash_of({ branch }),
        component: <StashDialog stashes={stashes} branch={branch} permissions={permissions} />,
    });
}

/** What the daemon said of a restore or a delete that did not work, under the reason the line of what became of the stash. */
function FailureNote({ failure }: { failure: StashFailure }) {
    return (
        <Alert color="danger" role="alert">
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            <AlertTitle>{failure.message}</AlertTitle>
            {failure.hint && <AlertDescription>{failure.hint}</AlertDescription>}
        </Alert>
    );
}

/** The selected file’s immutable sides, drawn by the regular Changes diff renderer. */
function FilePatch({
    file,
    stashes,
    stash,
}: {
    file: StashFile | undefined;
    stashes: BranchStashes;
    stash: GitManagedStash;
}) {
    const [result, setResult] = useState<GitFileSides>();
    const [failure, setFailure] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let live = true;
        setResult(undefined);
        setFailure(undefined);
        if (file)
            stashes.file(stash, file.path).then(
                answer => {
                    if (live) setResult(answer);
                },
                error => {
                    if (live) setFailure(errorMessage(error));
                }
            );
        return () => {
            live = false;
        };
    }, [stashes, stash.oid, file?.path, attempt]);
    if (!file) return null;
    if (failure) return <DiffEmptyState error={failure} onRetry={() => setAttempt(attempt + 1)} />;
    if (!result) return <Spinner size="xs" aria-label={m.desktop_workspace_loading_the_file()} />;
    if (result.state !== 'text')
        return <DiffEmptyState label={result.state === 'binary' ? CARD_TEXT.binary : CARD_TEXT.tooLarge} />;
    return <DiffView path={file.path} original={result.original} modified={result.modified} />;
}

/** The read of a stash's file list, for the snapshot named; read again when the snapshot changes. */
function useStashFiles(stashes: BranchStashes, stash: GitManagedStash | undefined) {
    const [state, setState] = useState<
        { oid: string; files: StashFile[] } | { oid: string; failure: string } | undefined
    >();
    const [attempt, setAttempt] = useState(0);
    const oid = stash?.oid;

    useEffect(() => {
        void attempt;
        if (!stash) return;

        let live = true;

        stashes.diff(stash).then(
            answer => {
                if (live) setState({ oid: stash.oid, files: stashFiles(answer) });
            },
            error => {
                if (live) setState({ oid: stash.oid, failure: errorMessage(error) });
            }
        );

        return () => {
            live = false;
        };
        // The snapshot is named by its object: another object of the same branch is another stash, read again.
    }, [stashes, oid, attempt]);

    return { state: state?.oid === oid ? state : undefined, retry: () => setAttempt(value => value + 1) };
}

/**
 * The dialog of a branch's stash. It follows the list: a stash replaced elsewhere is read again, one that is gone says so and offers nothing. **Restore** applies the changes to the
 * checkout and removes the stash only when that worked; **Delete stash…** asks first and leaves the files of the checkout alone. A failure is said in the dialog, the list and the
 * place are read again, and the stash stays in view, since the daemon keeps it.
 */
const StashDialog = observer(function StashDialog({
    stashes,
    branch,
    permissions,
}: {
    stashes: BranchStashes;
    branch: string;
    permissions: StashPermissions;
}) {
    const { modal } = useModalContext();
    const stash = stashes.of(branch);
    const { state, retry } = useStashFiles(stashes, stash);
    const [selected, setSelected] = useState<string>();
    const [failure, setFailure] = useState<StashFailure>();
    const files = state && 'files' in state ? state.files : undefined;
    const shown = useMemo(() => files?.find(file => file.path === selected) ?? files?.[0], [files, selected]);
    const status = stashes.facts.status.value;
    const onBranch = status?.isRepository === true && status.head.kind === 'branch' && status.head.name === branch;
    const busy = stashes.running !== undefined || stashes.facts.switching;
    const overlaps = onBranch && files?.some(file => status.entries.some(entry => entry.path === file.path));
    const restoreBlocked = !onBranch
        ? m.desktop_stash_switch_restore({ branch })
        : overlaps
          ? m.desktop_workspace_commit_or_discard_the_current_changes_first()
          : undefined;

    const restore = async () => {
        if (!permissions.restore() || !stash || busy || restoreBlocked) return;

        setFailure(undefined);
        modal.setDismissable(false);
        const outcome = await stashes.restore(stash);
        modal.setDismissable(true);

        if (outcome.ok) {
            toast.success({ message: m.desktop_stash_restored({ branch }) });
            modal.close();
        } else setFailure(outcome.failure);
    };

    const remove = () => {
        if (!permissions.remove() || !stash || busy) return;

        setFailure(undefined);
        openConfirmModal({
            title: m.desktop_stash_delete_question({ branch }),
            message:
                m.desktop_workspace_the_saved_changes_are_deleted_for_good_the_files_in_the_checkout_stay_as_they_are(),
            confirmLabel: m.desktop_workspace_delete_stash_action(),
            cancelVariant: 'filled',
            destructive: true,
            initialFocus: 'cancel',
            errorIn: 'dialog',
            onConfirm: async () => {
                if (!permissions.remove()) throw new Error(m.desktop_git_stash_operation_unavailable());
                const outcome = await stashes.remove(stash);

                if (!outcome.ok)
                    throw new Error(
                        outcome.failure.hint
                            ? `${outcome.failure.message}. ${outcome.failure.hint}`
                            : outcome.failure.message
                    );

                toast.success({ message: m.desktop_stash_deleted({ branch }) });
                modal.close();
            },
        });
    };

    return (
        <DialogLayout
            title={m.desktop_stash_of({ branch })}
            description={files ? `${filesWord(files.length)} saved on ${branch}, not committed` : undefined}
            actions={
                stash && (
                    <>
                        <Button
                            variant="filling"
                            color="danger"
                            isDisabled={busy || !permissions.remove()}
                            isPending={stashes.running === 'delete'}
                            onPress={remove}
                        >
                            {m.desktop_git_delete_stash()}
                        </Button>
                        <Button
                            color="primary"
                            isDisabled={busy || !permissions.restore() || restoreBlocked !== undefined}
                            disabledReason={restoreBlocked}
                            isPending={stashes.running === 'restore'}
                            onPress={() => void restore()}
                        >
                            {m.desktop_restore()}
                        </Button>
                    </>
                )
            }
        >
            {failure && <FailureNote failure={failure} />}
            {stashes.listFailure && !failure && (
                <FailureNote
                    failure={{ message: m.desktop_workspace_couldn_t_refresh_the_stashes(), hint: stashes.listFailure }}
                />
            )}
            {!stash ? (
                <Text variant="md" color="secondary">
                    {stashes.loading
                        ? m.desktop_workspace_reading_the_stash()
                        : m.desktop_workspace_no_branch_stash({ branch })}
                </Text>
            ) : state === undefined ? (
                <div className={styles.loading} role="status">
                    <Spinner size="xs" aria-label={m.desktop_workspace_reading_the_stash()} />
                    <Text variant="sm" color="secondary">
                        {m.desktop_workspace_reading_the_stash()}
                    </Text>
                </div>
            ) : 'failure' in state ? (
                <Alert color="danger" role="alert">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertTitle>{m.desktop_workspace_couldn_t_read_the_stash()}</AlertTitle>
                    <AlertDescription>{state.failure}</AlertDescription>
                    <Button variant="inline" size="sm" onPress={retry}>
                        {m.desktop_try_again()}
                    </Button>
                </Alert>
            ) : (
                <div className={styles.body}>
                    <ListBox
                        aria-label={m.desktop_workspace_stashed_files()}
                        size="sm"
                        className={styles.files}
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={shown ? [shown.path] : []}
                        onSelectionChange={keys => {
                            const [key] = keys === 'all' ? [] : [...keys];
                            if (key !== undefined) setSelected(String(key));
                        }}
                    >
                        {files?.map(file => (
                            <ListBoxItem key={file.path} id={file.path} textValue={file.path}>
                                <PathText path={file.path} />
                            </ListBoxItem>
                        ))}
                    </ListBox>
                    <div className={styles.diff}>
                        <FilePatch key={`${stash.oid}:${shown?.path}`} file={shown} stashes={stashes} stash={stash} />
                    </div>
                </div>
            )}
        </DialogLayout>
    );
});
