import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { FormField } from '@clowdy/components/FormField';
import { Menu, MenuItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { AttentionCircle, Check, ChevronDown } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { type Transport, TransportError } from '../../daemon/transport';
import { type PickerOption, PickerPopover } from '../../shared/PickerPopover';
import { CommitList } from '../chats/CommitList';
import { SummaryGroup } from '../chats/SummaryRow';
import styles from './BranchMergeDialog.module.css';
import { cachedBranchListing, readBranchListing } from './branchListings';
import { SYNC_WORDS } from './changesActions';
import { confirmAbortMerge } from './confirmAbortMerge';
import { forgeWords } from './forgeWords';
import { showGitFailure } from './GitFailureDialog';
import { type GitPlaceKey, gitFactsOf, placeRef } from './gitFacts';
import { enqueueRepoAction } from './repoQueue';
import { sourceControlPreferences } from './sourceControlPreferences';

import type {
    GitBranches,
    GitBranchMergePreview,
    GitBranchMergeRequest,
    GitBranchMergeResult,
    GitBranchMergeSelection,
    GitBranchMergeStrategy,
    GitSyncProgress,
} from '@clowdy/protocol';
import type { RemoteActions } from './RemoteActions';

export const MERGE_LABELS = { from: 'Merge from branch…', into: 'Merge into branch…' } as const;

type MergeDirection = GitBranchMergeSelection['direction'];
type DialogStrategy = Exclude<GitBranchMergeStrategy, 'fast-forward-only'>;
type MergeOutcome =
    | Extract<GitBranchMergeResult, { state: 'conflicts' | 'done' }>
    | { state: 'sync-conflicts'; target: string; targetPath: string; conflicts: number };
type MergeAction =
    | Extract<GitBranchMergeRequest, { action: 'abort' }>
    | { action: 'sync'; target: string; commit: string };

interface MergeOptions {
    transport: Transport;
    remote: RemoteActions;
    placeKey: GitPlaceKey;
    current: string;
    direction: MergeDirection;
    hasOrigin: boolean;
    /** Opens the outgoing merge directly on the folder's checkout, using this name until its current branch is read. */
    checkoutBranch?: string;
    mainBranch?: string;
    comparisonBase?: string;
    initialResult?: MergeOutcome;
    initialPreview?: GitBranchMergePreview;
    initialStrategy?: DialogStrategy;
    initialFailure?: Failure;
}

interface MergeChoice extends PickerOption {
    branch: string;
    remote?: true;
}

const localChoice = (name: string): MergeChoice => ({ id: `refs/heads/${name}`, label: name, branch: name });

function choicesOf(listing: GitBranches | undefined, current: string, includeOrigin: boolean): MergeChoice[] {
    if (!listing?.isRepository) return [];

    const local = listing.local.filter(branch => branch.name !== current).map(({ name }) => localChoice(name));
    const origin = includeOrigin
        ? listing.remote.map(({ name }) => ({
              id: `refs/remotes/origin/${name}`,
              label: `origin/${name}`,
              branch: name,
              remote: true as const,
          }))
        : [];

    return [...local, ...origin];
}

interface Failure {
    message: string;
    hint?: string;
}

const failureOf = (error: unknown): Failure => ({
    message: errorMessage(error),
    ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
});

const STRATEGIES: Record<DialogStrategy, { label: string; description: string }> = {
    merge: {
        label: 'Merge',
        description: 'Join the branch histories, using a fast-forward when possible',
    },
    squash: { label: 'Squash and merge', description: 'Combine incoming changes into one new commit' },
    rebase: { label: 'Rebase', description: 'Replay the current branch’s commits on the selected branch' },
};

function mergeBlock(
    { source, target, targetPath, mode, fastForwardOnly, conflictCheck }: GitBranchMergePreview,
    direction: MergeDirection,
    request: string | undefined
): Failure | undefined {
    if (mode === 'up-to-date') return undefined;
    if (fastForwardOnly && mode === 'merge-commit')
        return { message: `Can't merge into ${target} because Git is configured to require a fast-forward` };
    if (direction === 'into' && !targetPath)
        return {
            message: `Check out ${target} in the main worktree or another worktree, then reopen this dialog`,
            ...(request && {
                hint: `If ${target} is on your remote, you can create a ${request} targeting it instead`,
            }),
        };

    if (conflictCheck === 'conflicts')
        return {
            message: `Can't ${mode === 'squash' ? 'squash' : 'merge'} into ${target} because the branches conflict`,
            hint: `In a chat on ${target}, use Merge from branch to merge ${source} and resolve the conflicts`,
        };

    if ((mode === 'squash' || (direction === 'into' && mode === 'merge-commit')) && conflictCheck !== 'clean')
        return { message: "Couldn't check for merge conflicts" };
}

function FailureText({ failure }: { failure: Failure }) {
    return (
        <Alert color="danger">
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            <AlertDescription className="select-text">{failure.message}</AlertDescription>
            {failure.hint && (
                <Text variant="xs" color="secondary" select="text">
                    {failure.hint}
                </Text>
            )}
        </Alert>
    );
}

export function openBranchMergeDialog(options: MergeOptions): void {
    openFormDialog({
        id: 'branch-merge',
        width: 440,
        // A stray click outside keeps the picked branch and its preview: Escape and the close button close it.
        clickOut: false,
        component: <BranchMergeDialog {...options} />,
    });
}

function BranchMergeDialog({
    transport,
    remote,
    placeKey,
    current,
    direction,
    hasOrigin,
    checkoutBranch,
    mainBranch,
    comparisonBase,
    initialResult,
    initialPreview,
    initialStrategy,
    initialFailure,
}: MergeOptions) {
    const { modal } = useModalContext();
    const [listing, setListing] = useState<GitBranches | undefined>(() => cachedBranchListing(transport, placeKey));
    const [fetchFailed, setFetchFailed] = useState<Failure>();
    const [loading, setLoading] = useState(true);
    const [selected, setSelected] = useState<string>();
    const [strategy, setStrategy] = useState<DialogStrategy>(initialStrategy ?? 'merge');
    const [preview, setPreview] = useState<GitBranchMergePreview | undefined>(initialPreview);
    const [pending, setPending] = useState<MergeAction['action']>();
    const [syncPhase, setSyncPhase] = useState<GitSyncProgress['phase']>();
    const [result, setResult] = useState<MergeOutcome | undefined>(initialResult);
    const [failure, setFailure] = useState<Failure | undefined>(initialFailure);
    const previewRound = useRef(0);
    const selectionMade = useRef(false);
    const lastComparison = useRef<{ picked: MergeChoice; method: DialogStrategy } | undefined>(undefined);
    const pickerAnchor = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const [pickerOpen, setPickerOpen] = useState(false);

    const autoSync = sourceControlPreferences.autoSync;
    const smartMode = sourceControlPreferences.smartMode;
    const includeOrigin = direction === 'from' && hasOrigin;
    const fetchOrigin = includeOrigin && smartMode;
    const choices = useMemo(
        () => choicesOf(listing, current, includeOrigin && !fetchFailed),
        [listing, current, includeOrigin, fetchFailed]
    );
    const { projectId } = placeKey;
    const choice = choices.find(candidate => candidate.id === selected);
    const selection = choice && {
        direction,
        current,
        branch: choice.branch,
        ...(choice.remote && { remote: true as const }),
        ...(strategy !== 'merge' && { strategy }),
    };

    const compare = useCallback(
        async (picked: MergeChoice, method: DialogStrategy) => {
            lastComparison.current = { picked, method };
            const round = ++previewRound.current;

            setPreview(undefined);
            setFailure(undefined);

            try {
                const response = await transport.branchMergeGit(projectId, placeRef(placeKey), {
                    action: 'preview',
                    direction,
                    current,
                    branch: picked.branch,
                    ...(picked.remote && { remote: true as const }),
                    ...(method !== 'merge' && { strategy: method }),
                });

                if (response.state !== 'preview') throw new Error("Couldn't compare the branches");
                if (
                    (method === 'squash' || method === 'rebase') &&
                    response.mode !== method &&
                    response.mode !== 'up-to-date'
                )
                    throw new Error(`Update Clowdy to use ${STRATEGIES[method].label}`);
                if (round === previewRound.current) setPreview(response);
            } catch (error) {
                if (round === previewRound.current) setFailure(failureOf(error));
            }
        },
        [transport, projectId, placeKey, direction, current]
    );

    useEffect(() => {
        if (initialResult) return;
        let active = true;

        const apply = (branches: GitBranches, preferredCheckout: string | undefined, originAvailable: boolean) => {
            if (!active) return;
            setListing(branches);
            setLoading(false);
            if (selectionMade.current) return;
            const candidates = choicesOf(branches, current, originAvailable);
            const preferred = preferredCheckout && preferredCheckout !== current ? preferredCheckout : comparisonBase;
            const findChoice = (name: string | undefined) =>
                candidates.find(candidate => candidate.label === name) ??
                (name?.startsWith('origin/')
                    ? candidates.find(candidate => !candidate.remote && candidate.label === name.slice(7))
                    : undefined);
            const picked = findChoice(preferred) ?? (checkoutBranch ? undefined : findChoice(comparisonBase));
            if (picked) {
                selectionMade.current = true;
                setSelected(picked.id);
                void compare(picked, 'merge');
            }
        };
        const load = async () => {
            try {
                let preferredCheckout = mainBranch;
                if (checkoutBranch) {
                    const projects = await transport.getProjectsInfo(projectId);
                    if (!active) return;
                    const folder = projects
                        .find(project => project.projectId === projectId)
                        ?.folders.find(folder => folder.folderId === placeKey.folderId);
                    if (!folder?.exists || folder.detached || !folder.branch || folder.branch === current)
                        throw new Error('The main checkout is no longer on a different branch');

                    preferredCheckout = folder.branch;
                }

                const cached = cachedBranchListing(transport, placeKey);
                if (cached) apply(cached, preferredCheckout, includeOrigin);
                let originAvailable = includeOrigin;
                if (fetchOrigin) {
                    const fetching = remote.run('fetch', { report: false });

                    // Local choices stay available while origin is being fetched, even on the first opening.
                    const local = await readBranchListing(transport, placeKey).catch(() => undefined);
                    if (!active) return;
                    if (!cached && local?.isRepository) apply({ ...local, remote: [] }, preferredCheckout, false);

                    const fetch = await fetching;

                    if (!active) return;

                    if (!fetch.ok) {
                        originAvailable = false;
                        setFetchFailed({ message: "Couldn't fetch origin", hint: fetch.failure.message });
                    }
                }

                let branches = await readBranchListing(transport, placeKey);
                if (
                    checkoutBranch &&
                    preferredCheckout &&
                    branches.isRepository &&
                    !branches.local.some(branch => branch.name === preferredCheckout)
                ) {
                    branches = { ...branches, local: [...branches.local, { name: preferredCheckout }] };
                }

                const compared = lastComparison.current;
                apply(branches, preferredCheckout, originAvailable);
                if (
                    originAvailable &&
                    compared?.picked.remote &&
                    choicesOf(branches, current, true).some(candidate => candidate.id === compared.picked.id)
                )
                    void compare(compared.picked, compared.method);
            } catch (error) {
                if (active) setFailure(failureOf(error));
            } finally {
                if (active) setLoading(false);
            }
        };

        void load();

        return () => {
            active = false;
            previewRound.current++;
        };
    }, [
        includeOrigin,
        fetchOrigin,
        placeKey,
        projectId,
        remote,
        transport,
        checkoutBranch,
        current,
        compare,
        mainBranch,
        comparisonBase,
        initialResult,
    ]);

    const pick = (id: string) => {
        if (pending) return;

        const picked = choices.find(option => option.id === id);

        if (!picked) return;

        selectionMade.current = true;
        setSelected(id);
        void compare(picked, strategy);
    };

    const source = preview?.source ?? (direction === 'from' ? (choice?.label ?? '…') : current);
    const target = preview?.target ?? (direction === 'into' ? (choice?.label ?? checkoutBranch ?? '…') : current);
    const mergeMessage = (branch: string) =>
        strategy === 'rebase'
            ? `Rebased ${branch} onto ${source}`
            : strategy === 'squash'
              ? `Squashed into ${branch}`
              : `Merged into ${branch}`;

    const run = async (request: MergeAction) => {
        if (pending) return;

        setPending(request.action);
        setFailure(undefined);

        const sync = async (branch: string, commit: string) => {
            const synced = await transport.syncGit(
                projectId,
                placeRef(placeKey),
                { branch, commit, destination: true },
                progress => {
                    setSyncPhase(progress.phase);
                    if (progress.phase === 'push') {
                        setResult({ state: 'done', target: branch, commit: progress.commit, canPush: true });
                    }
                }
            );
            if (synced.state === 'conflicts') {
                setResult({
                    state: 'sync-conflicts',
                    target: synced.branch,
                    targetPath: synced.path,
                    conflicts: synced.conflicts,
                });
                return;
            }

            modal.cancel();
            toast.success({
                message: synced.pushed ? `${mergeMessage(branch)} and pushed to origin` : mergeMessage(branch),
            });
        };

        try {
            await enqueueRepoAction(transport, projectId, placeKey.folderId, async () => {
                if (request.action === 'sync') {
                    await sync(request.target, request.commit);
                    return;
                }

                const response = await transport.branchMergeGit(projectId, placeRef(placeKey), request);
                if (response.state !== 'aborted') throw new Error("Couldn't apply the branch action");

                modal.cancel();
                toast.info({
                    message:
                        response.operation === 'rebase'
                            ? `Rebase of ${response.target} aborted`
                            : `Merge into ${response.target} aborted`,
                });
            });
        } catch (error) {
            const cause = failureOf(error);
            setFailure(request.action === 'sync' ? { ...cause, message: `Sync failed: ${cause.message}` } : cause);
        } finally {
            gitFactsOf(transport).refreshFolder(placeKey);
            setPending(undefined);
            setSyncPhase(undefined);
        }
    };

    const blocked = preview
        ? mergeBlock(preview, direction, hasOrigin ? forgeWords(remote.facts.provider).request : undefined)
        : undefined;
    const upToDate = preview?.mode === 'up-to-date';
    const canMerge =
        selection !== undefined && preview !== undefined && preview.commitList !== undefined && !upToDate && !blocked;

    const merge = () => {
        if (!selection || !preview || !canMerge) return;
        const request = {
            action: 'merge' as const,
            ...selection,
            ...(autoSync && { autoSync: true }),
            recheck: true,
            ...(direction === 'into' && smartMode && { autoUpdateSource: true }),
            sourceCommit: preview.sourceCommit,
            targetCommit: preview.targetCommit,
            expectedMode: preview.mode,
        };
        const reopen = (outcome: MergeOutcome, initialFailure?: Failure) =>
            openBranchMergeDialog({
                transport,
                remote,
                placeKey,
                current,
                direction,
                hasOrigin,
                checkoutBranch,
                initialResult: outcome,
                initialPreview: preview,
                initialStrategy: strategy,
                initialFailure,
            });
        const activeLabel = strategy === 'rebase' ? 'Rebasing branches' : 'Merging branches';
        let phase = activeLabel;
        const progress = toast.progress({ title: phase, total: 1, initialValue: null, format: () => phase });
        modal.cancel();
        void (async () => {
            let outcome: MergeOutcome | undefined;
            let notice: (() => void) | undefined;
            try {
                await enqueueRepoAction(
                    transport,
                    projectId,
                    placeKey.folderId,
                    async () => {
                        const response = await transport.branchMergeGit(projectId, placeRef(placeKey), request);
                        if (response.state === 'conflicts') {
                            outcome = response;
                            const conflicts = response;
                            notice = () =>
                                toast.warning({
                                    title: `${strategy === 'rebase' ? 'Rebase' : 'Merge'} needs attention`,
                                    message: conflicts.conflicts
                                        ? `${conflicts.conflicts} ${conflicts.conflicts === 1 ? 'conflict' : 'conflicts'} in ${conflicts.target}`
                                        : `Paused in ${conflicts.target}`,
                                    timeout: 0,
                                    action: { label: 'Details', onPress: () => reopen(conflicts) },
                                });
                        } else if (response.state === 'done') {
                            outcome = response;
                            if (response.sync?.state === 'failed') {
                                const failure = response.sync;
                                notice = () =>
                                    toast.error({
                                        title: 'Sync failed',
                                        message: failure.message,
                                        timeout: 0,
                                        action: {
                                            label: 'Details',
                                            onPress: () =>
                                                reopen(response, {
                                                    ...failure,
                                                    message: `Sync failed: ${failure.message}`,
                                                }),
                                        },
                                    });
                            } else if (response.canPush && autoSync) {
                                phase = 'Syncing changes';
                                progress.update(null);
                                const synced =
                                    response.sync ??
                                    (await transport.syncGit(
                                        projectId,
                                        placeRef(placeKey),
                                        { branch: response.target, commit: response.commit, destination: true },
                                        next => {
                                            phase = SYNC_WORDS[next.phase];
                                            if (next.phase === 'push') outcome = { ...response, commit: next.commit };
                                            progress.update(null);
                                        }
                                    ));
                                if (synced.state === 'conflicts') {
                                    const conflicts: MergeOutcome = {
                                        state: 'sync-conflicts',
                                        target: synced.branch,
                                        targetPath: synced.path,
                                        conflicts: synced.conflicts,
                                    };
                                    notice = () =>
                                        toast.warning({
                                            title: 'Sync needs attention',
                                            message: conflicts.conflicts
                                                ? `${conflicts.conflicts} ${conflicts.conflicts === 1 ? 'conflict' : 'conflicts'} in ${conflicts.target}`
                                                : `Paused in ${conflicts.target}`,
                                            timeout: 0,
                                            action: { label: 'Details', onPress: () => reopen(conflicts) },
                                        });
                                } else
                                    notice = () =>
                                        toast.success({
                                            message: synced.pushed
                                                ? `${mergeMessage(response.target)} and pushed to origin`
                                                : mergeMessage(response.target),
                                        });
                            } else if (response.canPush && direction === 'into') {
                                notice = () =>
                                    toast.success({
                                        message: mergeMessage(response.target),
                                        timeout: 0,
                                        action: { label: 'Sync', onPress: () => reopen(response) },
                                    });
                            } else notice = () => toast.success({ message: mergeMessage(response.target) });
                        } else throw new Error("Couldn't apply the branch action");
                    },
                    {
                        onQueued: () => {
                            phase = 'Waiting in queue';
                            progress.update(null);
                        },
                        onStart: () => {
                            phase = activeLabel;
                            progress.update(null);
                        },
                    }
                );
            } catch (error) {
                const cause = failureOf(error);
                const saved = outcome;
                notice = () =>
                    toast.error({
                        title: saved ? 'Sync failed' : strategy === 'rebase' ? 'Rebase failed' : 'Merge failed',
                        message: cause.message,
                        timeout: 0,
                        action: {
                            label: 'Details',
                            onPress: () => {
                                if (saved?.state === 'done')
                                    reopen(saved, { ...cause, message: `Sync failed: ${cause.message}` });
                                else showGitFailure(strategy === 'rebase' ? 'Rebase failed' : 'Merge failed', cause);
                            },
                        },
                    });
            } finally {
                gitFactsOf(transport).refreshFolder(placeKey);
                progress.close();
                notice?.();
            }
        })();
    };

    const actionLabel =
        preview?.mode === 'merge-commit' && strategy === 'merge' ? 'Create merge commit' : STRATEGIES[strategy].label;
    const actionStatus = !selection
        ? 'Select a branch'
        : upToDate
          ? 'Already up to date'
          : !preview && !failure
            ? 'Comparing branches…'
            : undefined;
    const done = result?.state === 'done';
    const isWorking = pending !== undefined;
    // What the footer has to offer: the merge itself, or after it Abort for a merge or rebase that stopped on conflicts and Sync for one that is done. Nothing else is left to press.
    const hasActions =
        !result ||
        (result.state === 'conflicts' && (result.conflicts > 0 || result.operation === 'rebase')) ||
        result.state === 'done';
    const modeDisabled = !selection || upToDate || (!preview && !failure);
    // The mode menu is part of the merge button alone: while the merge and the sync after it run, one full-width button carries the spinner, so nothing is dimmed, hidden or resized halfway.
    const showMode = !result && !isWorking;
    const syncLabel = syncPhase ? SYNC_WORDS[syncPhase] : 'Syncing…';
    // While the merge and the sync after it run, the dialog stays: Escape, an outside click and the close button wait for them.
    useEffect(() => {
        modal.setDismissable(!isWorking);
    }, [modal, isWorking]);

    const mergeMenu = (
        <Menu
            size="sm"
            aria-label="Merge mode"
            selectionMode="single"
            selectedKeys={[strategy]}
            disallowEmptySelection
            onAction={key => {
                const next = key as DialogStrategy;
                if (next === strategy) return;
                setStrategy(next);
                if (choice) void compare(choice, next);
            }}
        >
            {(Object.keys(STRATEGIES) as DialogStrategy[])
                .filter(id => direction === 'from' || id !== 'rebase')
                .map(id => (
                    <MenuItem
                        key={id}
                        id={id}
                        text={STRATEGIES[id].label}
                        description={STRATEGIES[id].description}
                        endAffix={strategy === id ? <Check aria-hidden="true" /> : undefined}
                        stacked
                    />
                ))}
        </Menu>
    );
    // The merge, or Sync once a merge is done; it is not shown for a merge that stopped on conflicts.
    const primary = {
        size: 'md',
        color: 'contrast',
        fullWidth: true,
        isDisabled: !result && !canMerge,
        isPending: pending === 'sync',
        onPress:
            result?.state === 'done'
                ? () => void run({ action: 'sync', target: result.target, commit: result.commit })
                : merge,
        children: result ? (pending === 'sync' ? syncLabel : `Sync ${result.target}`) : (actionStatus ?? actionLabel),
    } as const;

    return (
        <DialogLayout
            title={
                <span className={styles.title}>
                    {result?.state === 'conflicts' && result.target === source
                        ? `Update ${source} from ${target}`
                        : strategy === 'rebase'
                          ? `${done ? 'Rebased' : 'Rebase'} ${target} onto ${source}`
                          : `${done ? (strategy === 'squash' ? 'Squashed' : 'Merged') : 'Merge'} ${source} into ${target}`}
                </span>
            }
        >
            {!result && (loading || listing) && (
                <FormField layout="vertical">
                    <FormField.Label>
                        <Text variant="xs" weight="medium">
                            {direction === 'from' ? 'Source branch' : 'Destination branch'}
                        </Text>
                    </FormField.Label>
                    <Button
                        ref={pickerAnchor}
                        contentClassName={styles.branchValue}
                        variant="bordered"
                        fullWidth
                        aria-label={direction === 'from' ? 'Source branch' : 'Destination branch'}
                        aria-haspopup="listbox"
                        aria-expanded={pickerOpen}
                        isDisabled={isWorking || choices.length === 0}
                        onPress={() => setPickerOpen(true)}
                    >
                        <span className={styles.branchLabel}>
                            {choice?.label ?? (loading ? 'Loading branches…' : 'Select a branch')}
                        </span>
                        <ChevronDown aria-hidden="true" />
                    </Button>
                    {pickerOpen && (
                        <PickerPopover
                            anchor={pickerAnchor.current}
                            width="trigger"
                            options={choices}
                            selectedIds={selected ? [selected] : []}
                            aria-label={direction === 'from' ? 'Source branch' : 'Destination branch'}
                            placeholder="Filter branches"
                            onPick={pick}
                            onClose={() => setPickerOpen(false)}
                        />
                    )}
                </FormField>
            )}
            {!result && fetchFailed && <FailureText failure={fetchFailed} />}
            {!result &&
                !upToDate &&
                (preview || (!failure && (loading || selection))) &&
                (preview?.commitList ? (
                    <CommitList
                        key={`${preview.sourceCommit}/${preview.targetCommit}/${preview.mode}`}
                        commits={preview.commitList}
                        total={preview.commitList.length}
                        headingInset={false}
                        empty={
                            <Text variant="sm" color="secondary">
                                No branch commits
                            </Text>
                        }
                        wrapContent={content => (
                            <Card
                                variant="filled"
                                padding={preview.commitList?.length ? 'xxs' : 'xs'}
                                paddingX={preview.commitList?.length ? '0' : undefined}
                                className={preview.commitList?.length === 0 ? styles.previewStatus : undefined}
                            >
                                {content}
                            </Card>
                        )}
                    />
                ) : (
                    <SummaryGroup title="Commits" headingInset={false}>
                        <Card variant="filled" padding="xs" className={styles.previewStatus}>
                            {!preview ? (
                                <Spinner size="xs" aria-label="Comparing branches" />
                            ) : (
                                <Text variant="sm" color="secondary" role="status">
                                    Commit preview unavailable
                                </Text>
                            )}
                        </Card>
                    </SummaryGroup>
                ))}
            {!result && blocked && <FailureText failure={blocked} />}
            {(result?.state === 'conflicts' || result?.state === 'sync-conflicts') && (
                <Card variant="filled" className={styles.detail} role="status">
                    <Text variant="sm" color={result.conflicts > 0 ? 'warning' : undefined}>
                        {result.conflicts === 0
                            ? `${result.state === 'conflicts' && result.operation === 'rebase' ? 'Rebase paused' : 'Complete the merge'} in ${result.target}`
                            : `${result.conflicts} ${result.conflicts === 1 ? 'conflict' : 'conflicts'} in ${result.target}`}
                    </Text>
                    <Text color="secondary" variant="xs" select="text">
                        {result.targetPath}
                    </Text>
                    {result.state === 'sync-conflicts' && (
                        <Text color="secondary" variant="xs">
                            Resolve the conflicts in this checkout and complete the merge to resume sync
                        </Text>
                    )}
                    {result.state === 'conflicts' && result.operation !== 'rebase' && (
                        <Text color="secondary" variant="xs">
                            Resolve any conflicts and complete the merge in this checkout, or abort it below
                        </Text>
                    )}
                    {result.state === 'conflicts' && result.operation === 'rebase' && (
                        <Text color="secondary" variant="xs">
                            {result.conflicts > 0
                                ? 'Resolve the conflicts and continue the rebase in this checkout'
                                : 'Continue the rebase in this checkout'}
                        </Text>
                    )}
                </Card>
            )}
            {failure && <FailureText failure={failure} />}
            {hasActions && (
                <div className={styles.actions}>
                    {!result && (
                        <span className={styles.visuallyHidden} role="status">
                            {selection ? actionStatus : undefined}
                        </span>
                    )}
                    {(!result || result.state === 'done') &&
                        (showMode ? (
                            <SplitButton
                                {...primary}
                                wrap
                                menuLabel="Choose merge mode"
                                isMenuDisabled={modeDisabled}
                                menuPlacement="top end"
                                menuWidth={300}
                                menu={mergeMenu}
                            />
                        ) : (
                            // The button that carries the spinner takes the split button's place; it takes the focus the pressed half had.
                            <Button {...primary} truncate autoFocus />
                        ))}
                    {result?.state === 'conflicts' && (result.conflicts > 0 || result.operation === 'rebase') && (
                        <Button
                            size="md"
                            variant="bordered"
                            fullWidth
                            isDisabled={isWorking}
                            isPending={pending === 'abort'}
                            onPress={() =>
                                confirmAbortMerge(
                                    () =>
                                        run({
                                            action: 'abort',
                                            target: result.target,
                                            commit: result.commit,
                                            sourceCommit: result.sourceCommit,
                                            ...(result.operation && { operation: result.operation }),
                                        }),
                                    result.operation
                                )
                            }
                        >
                            {result.operation === 'rebase' ? 'Abort rebase' : 'Abort merge'}
                        </Button>
                    )}
                    {/* No Cancel or Done: the window's close button and Escape already close it. */}
                </div>
            )}
        </DialogLayout>
    );
}
