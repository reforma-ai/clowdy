import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { FormField } from '@clowdy/components/FormField';
import { Menu, MenuItem, MenuSection, MenuSeparator } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AiStar, ArrowUpRight, AttentionCircle, Check, ChevronDown, MergeBase, MergeInto } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { type Transport, TransportError } from '../../daemon/transport';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { displayError } from '../../shared/i18nDaemon';
import { type PickerOption, PickerPopover } from '../../shared/PickerPopover';
import { CommitList } from '../chats/CommitList';
import { SummaryGroup } from '../chats/SummaryRow';
import { openEffects, refreshFolderGit } from '../openWith';
import styles from './BranchMergeDialog.module.css';
import { cachedBranchListing, readBranchListing } from './branchListings';
import { usePullRequestCreation } from './CreatePullRequest';
import { RUNNING_WORDS, SYNC_WORDS } from './changesActions';
import { confirmAbortMerge } from './confirmAbortMerge';
import { FileListCard } from './FileListCard';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { overwrittenFilesOf, showGitFailure } from './GitFailureDialog';
import { gitAutoSyncOf } from './gitAutoSync';
import { type GitPlaceKey, gitFactsOf, type PlaceFacts, placeRef } from './gitFacts';
import { gitSmartModeOf } from './gitSmartMode';
import { type RemoteActions, remoteActionsOf } from './RemoteActions';
import { enqueueRepoAction } from './repoQueue';
import { sourceControlPreferences } from './sourceControlPreferences';

import type {
    GitBranches,
    GitBranchMergePreview,
    GitBranchMergeRequest,
    GitBranchMergeResult,
    GitBranchMergeSelection,
    GitBranchMergeStrategy,
    GitPullRequestInfo,
    GitSyncProgress,
} from '@clowdy/protocol';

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
    /** The verified branch to preselect as the merge destination when opening from a shortcut or recommendation. */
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

/** The same destination preference for a merge opened from Changes or Info. */
export function branchMergeOptions(
    facts: PlaceFacts,
    transport: Transport,
    mainBranch?: string
): Omit<MergeOptions, 'direction'> | undefined {
    const status = facts.status.value;
    if (status?.isRepository !== true || status.head.kind !== 'branch') return undefined;

    return {
        transport,
        remote: remoteActionsOf(facts, transport, () => gitFactsOf(transport).refresh(facts.key)),
        placeKey: facts.key,
        current: status.head.name,
        hasOrigin: status.origin,
        mainBranch: status.mainWorktree?.branch ?? mainBranch,
        comparisonBase: status.base.state === 'ready' ? status.base.name : undefined,
    };
}

const localChoice = (name: string): MergeChoice => ({ id: `refs/heads/${name}`, label: name, branch: name });

function choicesOf(
    listing: GitBranches | undefined,
    current: string,
    includeOrigin: boolean,
    mainBranch?: string
): MergeChoice[] {
    if (!listing?.isRepository) return [];

    const local = listing.local.filter(branch => branch.name !== current).map(({ name }) => localChoice(name));
    if (
        listing.truncated &&
        mainBranch &&
        mainBranch !== current &&
        !local.some(choice => choice.branch === mainBranch)
    )
        local.push(localChoice(mainBranch));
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
    details?: unknown;
}

function mergeConflictFailure(source: string, target: string, strategy: 'merge' | 'squash'): Failure {
    return {
        message:
            strategy === 'squash'
                ? m.desktop_git_squash_conflict({ target })
                : m.desktop_git_merge_conflict({ target }),
        hint: m.desktop_git_merge_conflict_hint({ source, target, action: m.desktop_git_merge_from_branch() }),
    };
}

function failureOf(error: unknown): Failure {
    if (!(error instanceof TransportError)) return { message: errorMessage(error) };

    const { details } = error;
    if (details && typeof details === 'object' && 'mergeConflict' in details) {
        const { mergeConflict } = details;
        if (mergeConflict && typeof mergeConflict === 'object') {
            const { source, target, strategy } = mergeConflict as Record<string, unknown>;
            if (
                typeof source === 'string' &&
                typeof target === 'string' &&
                (strategy === 'merge' || strategy === 'squash')
            )
                return mergeConflictFailure(source, target, strategy);
        }
    }

    return { message: displayError(error), hint: error.hint, details };
}

const STRATEGIES: Record<DialogStrategy, { label: string; description: string }> = {
    merge: {
        get label() {
            return m.desktop_workspace_merge();
        },
        get description() {
            return m.desktop_workspace_join_the_branch_histories_using_a_fast_forward_when_possible();
        },
    },
    squash: {
        get label() {
            return m.desktop_workspace_squash_and_merge();
        },
        get description() {
            return m.desktop_workspace_combine_incoming_changes_into_one_new_commit();
        },
    },
    rebase: {
        label: 'Rebase',
        get description() {
            return m.desktop_workspace_replay_the_current_branch_s_commits_on_the_selected_branch();
        },
    },
};

function mergeBlock(
    { source, target, targetPath, mode, fastForwardOnly, conflictCheck }: GitBranchMergePreview,
    direction: MergeDirection,
    request: string | undefined
): Failure | undefined {
    if (mode === 'up-to-date') return undefined;
    if (fastForwardOnly && mode === 'merge-commit')
        return { message: m.desktop_git_merge_requires_fast_forward({ target }) };
    if (direction === 'into' && !targetPath)
        return {
            message: m.desktop_git_checkout_to_merge_reopen({ target }),
            ...(request && {
                hint: m.desktop_git_checkout_to_merge_request_hint({ target, request }),
            }),
        };

    if (conflictCheck === 'conflicts')
        return mergeConflictFailure(source, target, mode === 'squash' ? 'squash' : 'merge');

    if ((mode === 'squash' || (direction === 'into' && mode === 'merge-commit')) && conflictCheck !== 'clean')
        return { message: m.desktop_workspace_couldn_t_check_for_merge_conflicts() };
}

function FailureText({ failure }: { failure: Failure }) {
    const files = overwrittenFilesOf(failure.details);

    return (
        <>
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
            {files.length > 0 && <FileListCard paths={files} />}
        </>
    );
}

export function openBranchMergeDialog(options: MergeOptions): void {
    openFormDialog({
        id: 'branch-merge',
        width: 440,
        // A stray click outside keeps the picked branch and its preview: Escape and the close button close it.
        clickOut: false,
        component: (
            <PlaceTransportProvider value={options.transport}>
                <BranchMergeDialog {...options} />
            </PlaceTransportProvider>
        ),
    });
}

async function readMergePreview(
    transport: Transport,
    placeKey: GitPlaceKey,
    selection: GitBranchMergeSelection
): Promise<GitBranchMergePreview> {
    const response = await transport.branchMergeGit(placeKey.projectId, placeRef(placeKey), {
        action: 'preview',
        ...selection,
    });
    if (response.state !== 'preview') throw new Error(m.desktop_git_compare_branches_failed());

    return response;
}

export async function openBaseMerge(
    options: Omit<MergeOptions, 'direction'>,
    targetBranch: string,
    signal: AbortSignal
): Promise<void> {
    const { transport, placeKey, current } = options;

    try {
        const compared = await readMergePreview(transport, placeKey, {
            direction: 'into',
            current,
            branch: targetBranch,
        }).then(
            initialPreview => ({ initialPreview }),
            error => ({ initialFailure: failureOf(error) })
        );
        if (signal.aborted) return;

        if ('initialPreview' in compared && compared.initialPreview.mode === 'up-to-date') {
            toast.info({ message: m.desktop_git_target_already_merged({ branch: targetBranch }) });
        } else {
            openBranchMergeDialog({ ...options, direction: 'into', checkoutBranch: targetBranch, ...compared });
        }
    } catch (error) {
        if (!signal.aborted) showGitFailure(m.desktop_workspace_merge_failed(), failureOf(error));
    }
}

const BranchMergeDialog = observer(function BranchMergeDialog({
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
    const [selected, setSelected] = useState(() => (checkoutBranch ? localChoice(checkoutBranch).id : undefined));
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

    const autoSync = gitAutoSyncOf(transport).enabled === true;
    const smartModeStore = gitSmartModeOf(transport);
    const smartModeSettled =
        smartModeStore.enabled !== undefined || smartModeStore.unsupported || smartModeStore.error !== undefined;
    const smartMode = smartModeStore.unsupported ? sourceControlPreferences.smartMode : smartModeStore.enabled === true;
    const includeOrigin = direction === 'from' && hasOrigin;
    const waitingForSmartMode = includeOrigin && !smartModeSettled;
    const fetchOrigin = includeOrigin && smartMode;
    const choices = useMemo(() => {
        const candidates = choicesOf(listing, current, includeOrigin && !fetchFailed, mainBranch);
        if (checkoutBranch && !candidates.some(choice => !choice.remote && choice.branch === checkoutBranch))
            candidates.push(localChoice(checkoutBranch));

        return candidates;
    }, [listing, current, includeOrigin, fetchFailed, checkoutBranch, mainBranch]);
    const { projectId } = placeKey;
    const choice = choices.find(candidate => candidate.id === selected);
    const destinationBranch = direction === 'into' && hasOrigin && !result ? choice?.branch : undefined;
    const [requestRead, setRequestRead] = useState<{ branch: string; info?: GitPullRequestInfo }>();
    useEffect(() => {
        if (!destinationBranch) return;
        let active = true;
        setRequestRead(undefined);
        void transport.getGitPullRequest(projectId, placeRef(placeKey), destinationBranch).then(
            info => {
                if (active) setRequestRead({ branch: destinationBranch, info });
            },
            () => {
                if (active) setRequestRead({ branch: destinationBranch });
            }
        );
        return () => {
            active = false;
        };
    }, [destinationBranch, transport, projectId, placeKey]);
    const destinationInfo = requestRead?.branch === destinationBranch ? requestRead?.info : undefined;
    const requestInfo = destinationInfo?.isRepository ? destinationInfo : undefined;
    const requestTarget = requestInfo?.requestDestination;
    const checkingDestination = destinationBranch !== undefined && requestRead?.branch !== destinationBranch;
    const protectedDestination =
        !!requestTarget &&
        requestTarget.name === destinationBranch &&
        (requestTarget.protection === 'protected' ||
            (!requestTarget.protection &&
                !!requestTarget.commit &&
                requestInfo?.access === 'ready' &&
                requestInfo.defaultBranch === destinationBranch));
    const requestSelection =
        requestInfo?.repo &&
        requestTarget?.commit &&
        requestTarget.name === destinationBranch &&
        preview &&
        preview.target === destinationBranch &&
        preview.targetCommit === requestTarget.commit &&
        preview.commits > 0
            ? {
                  info: { ...requestInfo, repo: requestInfo.repo },
                  base: { name: requestTarget.name, commit: requestTarget.commit },
                  source: current,
                  sourceCommit: preview.sourceCommit,
              }
            : undefined;
    const { generation } = usePullRequestCreation({ facts: remote.facts, selected: requestSelection });
    const requestWords = forgeWords(requestInfo?.provider);
    const canGenerate = requestSelection && generation && !generation.disabled && !generation.generating;
    const generate = () => {
        if (!canGenerate) return;
        generation.run();
        modal.cancel();
    };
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
                const response = await readMergePreview(transport, placeKey, {
                    direction,
                    current,
                    branch: picked.branch,
                    ...(picked.remote && { remote: true as const }),
                    ...(method !== 'merge' && { strategy: method }),
                });

                if (
                    (method === 'squash' || method === 'rebase') &&
                    response.mode !== method &&
                    response.mode !== 'up-to-date'
                )
                    throw new Error(m.desktop_git_branch_action_update_required({ action: STRATEGIES[method].label }));
                if (round === previewRound.current) setPreview(response);
            } catch (error) {
                if (round === previewRound.current) setFailure(failureOf(error));
            }
        },
        [transport, placeKey, direction, current]
    );

    useEffect(() => {
        if (initialResult || waitingForSmartMode) return;
        let active = true;

        const apply = (branches: GitBranches, originAvailable: boolean, fresh: boolean) => {
            if (!active) return;
            setListing(branches);
            setLoading(false);
            if (checkoutBranch || selectionMade.current) return;
            const candidates = choicesOf(branches, current, originAvailable, mainBranch);
            const preferred = mainBranch && mainBranch !== current ? mainBranch : undefined;
            const main = candidates.find(candidate => !candidate.remote && candidate.branch === preferred);
            const base =
                (fresh || preferred === undefined) &&
                (candidates.find(candidate => candidate.label === comparisonBase) ??
                    (comparisonBase?.startsWith('origin/')
                        ? candidates.find(candidate => !candidate.remote && candidate.label === comparisonBase.slice(7))
                        : undefined));
            const picked = main ?? base;
            if (picked) {
                selectionMade.current = true;
                setSelected(picked.id);
                void compare(picked, 'merge');
            }
        };
        const load = async () => {
            try {
                const cached = cachedBranchListing(transport, placeKey);
                if (cached) apply(cached, includeOrigin, false);
                let originAvailable = includeOrigin;
                if (fetchOrigin) {
                    const fetching = remote.run('fetch', { report: false });

                    // Local choices stay available while origin is being fetched, even on the first opening.
                    const local = await readBranchListing(transport, placeKey).catch(() => undefined);
                    if (!active) return;
                    if (!cached && local?.isRepository) apply({ ...local, remote: [] }, false, false);

                    const fetch = await fetching;

                    if (!active) return;

                    if (!fetch.ok) {
                        originAvailable = false;
                        setFetchFailed({
                            message: m.desktop_workspace_couldn_t_fetch_origin(),
                            hint: fetch.failure.message,
                        });
                    }
                }

                const branches = await readBranchListing(transport, placeKey);
                const compared = lastComparison.current;
                apply(branches, originAvailable, true);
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
        waitingForSmartMode,
        fetchOrigin,
        placeKey,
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
        const initialLabel =
            request.action === 'sync'
                ? m.desktop_workspace_syncing()
                : request.operation === 'rebase'
                  ? m.desktop_workspace_aborting_rebase()
                  : RUNNING_WORDS.abort;
        const activity = remote.trackActivity(initialLabel);

        const sync = async (branch: string, commit: string) => {
            const synced = await transport.syncGit(
                projectId,
                placeRef(placeKey),
                { branch, commit, destination: true },
                progress => {
                    setSyncPhase(progress.phase);
                    activity.setLabel(SYNC_WORDS[progress.phase]);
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
            await enqueueRepoAction(
                transport,
                projectId,
                placeKey.folderId,
                async () => {
                    if (request.action === 'sync') {
                        await sync(request.target, request.commit);
                        return;
                    }

                    const response = await transport.branchMergeGit(projectId, placeRef(placeKey), request);
                    if (response.state !== 'aborted') throw new Error(m.desktop_git_apply_branch_action_failed());

                    modal.cancel();
                    toast.info({
                        message:
                            response.operation === 'rebase'
                                ? m.desktop_git_rebase_aborted({ target: response.target })
                                : m.desktop_git_merge_aborted({ target: response.target }),
                    });
                },
                {
                    onQueued: () => activity.setLabel(m.desktop_git_waiting_in_queue()),
                    onStart: () => activity.setLabel(initialLabel),
                }
            );
        } catch (error) {
            const cause = failureOf(error);
            setFailure(
                request.action === 'sync'
                    ? { ...cause, message: m.desktop_git_sync_failed_reason({ reason: cause.message }) }
                    : cause
            );
        } finally {
            activity.done();
            refreshFolderGit(placeKey.projectId, placeKey.folderId);
            gitFactsOf(transport).refreshFolder(placeKey);
            setPending(undefined);
            setSyncPhase(undefined);
        }
    };

    const blocked =
        preview && !checkingDestination && !protectedDestination
            ? mergeBlock(preview, direction, hasOrigin ? forgeWords(remote.facts.provider).request : undefined)
            : undefined;
    const upToDate = preview?.mode === 'up-to-date';
    const canMerge =
        selection !== undefined &&
        preview !== undefined &&
        preview.commitList !== undefined &&
        !upToDate &&
        !blocked &&
        !checkingDestination &&
        !protectedDestination;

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
        const activeLabel =
            strategy === 'rebase' ? m.desktop_workspace_rebasing_branches() : m.desktop_workspace_merging_branches();
        let phase: string = activeLabel;
        const progress = toast.progress({
            title: phase,
            icon: strategy === 'rebase' ? MergeBase : MergeInto,
            initialValue: null,
            phase: () => phase,
        });
        const gitFacts = gitFactsOf(transport);
        const release = gitFacts.observe(placeKey);
        const activity = remote.trackActivity(activeLabel);
        const setPhase = (next: string) => {
            phase = next;
            activity.setLabel(next);
            progress.update(null);
        };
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
                                    title:
                                        strategy === 'rebase'
                                            ? m.desktop_workspace_rebase_attention()
                                            : m.desktop_workspace_merge_attention(),
                                    message: conflicts.conflicts
                                        ? `${conflicts.conflicts} ${conflicts.conflicts === 1 ? 'conflict' : 'conflicts'} in ${conflicts.target}`
                                        : m.desktop_git_paused_in({ target: conflicts.target }),
                                    timeout: 0,
                                    action: {
                                        get label() {
                                            return m.desktop_workspace_details();
                                        },
                                        onPress: () => reopen(conflicts),
                                    },
                                });
                        } else if (response.state === 'done') {
                            outcome = response;
                            if (response.sync?.state === 'failed') {
                                const failure = response.sync;
                                notice = () =>
                                    toast.error({
                                        title: m.desktop_workspace_sync_failed(),
                                        timeout: 0,
                                        action: {
                                            get label() {
                                                return m.desktop_workspace_details();
                                            },
                                            onPress: () =>
                                                reopen(response, {
                                                    ...failure,
                                                    message: m.desktop_git_sync_failed_reason({
                                                        reason: displayError(failure),
                                                    }),
                                                }),
                                        },
                                    });
                            } else if (response.canPush && autoSync) {
                                setPhase(m.desktop_workspace_syncing());
                                const synced =
                                    response.sync ??
                                    (await transport.syncGit(
                                        projectId,
                                        placeRef(placeKey),
                                        { branch: response.target, commit: response.commit, destination: true },
                                        next => {
                                            if (next.phase === 'push') outcome = { ...response, commit: next.commit };
                                            setPhase(SYNC_WORDS[next.phase]);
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
                                            title: m.desktop_workspace_sync_needs_attention(),
                                            message: conflicts.conflicts
                                                ? `${conflicts.conflicts} ${conflicts.conflicts === 1 ? 'conflict' : 'conflicts'} in ${conflicts.target}`
                                                : m.desktop_git_paused_in({ target: conflicts.target }),
                                            timeout: 0,
                                            action: {
                                                get label() {
                                                    return m.desktop_workspace_details();
                                                },
                                                onPress: () => reopen(conflicts),
                                            },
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
                                        action: {
                                            get label() {
                                                return m.desktop_workspace_sync();
                                            },
                                            onPress: () => reopen(response),
                                        },
                                    });
                            } else notice = () => toast.success({ message: mergeMessage(response.target) });
                        } else throw new Error(m.desktop_git_apply_branch_action_failed());
                    },
                    {
                        onQueued: () => setPhase(m.desktop_git_waiting_in_queue()),
                        onStart: () => setPhase(activeLabel),
                    }
                );
            } catch (error) {
                const cause = failureOf(error);
                const saved = outcome;
                // Git's own words are for Details: their first line alone says little.
                notice = () =>
                    toast.error({
                        title: saved
                            ? m.desktop_workspace_sync_failed()
                            : strategy === 'rebase'
                              ? m.desktop_workspace_rebase_failed()
                              : m.desktop_workspace_merge_failed(),
                        timeout: 0,
                        action: {
                            get label() {
                                return m.desktop_workspace_details();
                            },
                            onPress: () => {
                                if (saved?.state === 'done')
                                    reopen(saved, {
                                        ...cause,
                                        message: m.desktop_git_sync_failed_reason({ reason: cause.message }),
                                    });
                                else
                                    showGitFailure(
                                        strategy === 'rebase'
                                            ? m.desktop_workspace_rebase_failed()
                                            : m.desktop_workspace_merge_failed(),
                                        cause,
                                        undefined,
                                        transport
                                    );
                            },
                        },
                    });
            } finally {
                activity.done();
                refreshFolderGit(placeKey.projectId, placeKey.folderId);
                gitFacts.refreshFolder(placeKey);
                progress.close();
                release();
                notice?.();
            }
        })();
    };

    const actionLabel =
        preview?.mode === 'merge-commit' && strategy === 'merge'
            ? m.desktop_workspace_create_merge_commit()
            : STRATEGIES[strategy].label;
    const actionStatus = !selection
        ? m.desktop_workspace_select_a_branch()
        : upToDate
          ? m.desktop_workspace_already_up_to_date()
          : checkingDestination || (!preview && !failure)
            ? m.desktop_workspace_comparing_branches_action()
            : undefined;
    const done = result?.state === 'done';
    const isWorking = pending !== undefined;
    // What the footer has to offer: the merge itself, or after it Abort for a merge or rebase that stopped on conflicts and Sync for one that is done. Nothing else is left to press.
    const hasActions =
        !result ||
        (result.state === 'conflicts' && (result.conflicts > 0 || result.operation === 'rebase')) ||
        result.state === 'done';
    const modeDisabled = !selection || upToDate || checkingDestination || (!preview && !failure);
    // The mode menu is part of the merge button alone: while the merge and the sync after it run, one full-width button carries the spinner, so nothing is dimmed, hidden or resized halfway.
    const showMode = !result && !isWorking && !protectedDestination;
    const syncLabel = syncPhase ? SYNC_WORDS[syncPhase] : m.desktop_workspace_syncing();
    // While the merge and the sync after it run, the dialog stays: Escape, an outside click and the close button wait for them.
    useEffect(() => {
        modal.setDismissable(!isWorking);
    }, [modal, isWorking]);

    const mergeMenu = (
        <Menu size="sm" aria-label={m.desktop_workspace_merge_mode()}>
            <MenuSection
                aria-label={m.desktop_workspace_merge_mode()}
                selectionMode="single"
                selectedKeys={[strategy]}
                disallowEmptySelection
                onSelectionChange={keys => {
                    if (keys === 'all') return;
                    const [next] = keys as Set<DialogStrategy>;
                    if (!next || next === strategy) return;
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
            </MenuSection>
            {requestSelection && generation && (
                <>
                    <MenuSeparator />
                    <MenuItem
                        id="generate-request"
                        icon={<AiStar aria-hidden="true" />}
                        text={generation.label}
                        description={generation.detail}
                        isDisabled={!canGenerate}
                        onAction={generate}
                    />
                </>
            )}
        </Menu>
    );
    // A protected branch takes the work through a pull request alone, so one that is open already is where to go on.
    const branchRequest = requestInfo?.pullRequest;
    const openRequest =
        protectedDestination &&
        !result &&
        !actionStatus &&
        (branchRequest?.state === 'open' || branchRequest?.state === 'draft')
            ? branchRequest
            : undefined;
    const requestLabel = openRequest ? (
        <>
            <ArrowUpRight aria-hidden="true" />
            {m.desktop_git_request_open({ request: pullRequestNumber(openRequest.number, requestInfo?.provider) })}
        </>
    ) : (
        m.desktop_git_request_generate({ request: requestWords.short })
    );
    const doneLabel = pending === 'sync' ? syncLabel : `Sync ${result?.target}`;
    const primaryLabel = result ? doneLabel : (actionStatus ?? (protectedDestination ? requestLabel : actionLabel));
    // The merge, or Sync once a merge is done; it is not shown for a merge that stopped on conflicts.
    const primary = {
        size: 'md',
        color: 'contrast',
        fullWidth: true,
        isDisabled: !result && !openRequest && (protectedDestination ? !canGenerate : !canMerge),
        disabledReason:
            protectedDestination && !upToDate && !canGenerate && !openRequest
                ? (generation?.detail ?? m.desktop_git_request_target_changed())
                : undefined,
        isPending: pending === 'sync',
        onPress:
            result?.state === 'done'
                ? () => void run({ action: 'sync', target: result.target, commit: result.commit })
                : openRequest
                  ? () => {
                        openEffects.openUrl(openRequest.url);
                        modal.cancel();
                    }
                  : protectedDestination
                    ? generate
                    : merge,
        children: primaryLabel,
    } as const;

    return (
        <DialogLayout
            title={
                <span className={styles.title}>
                    {result?.state === 'conflicts' && result.target === source
                        ? m.desktop_git_update_source_from_target({ source, target })
                        : strategy === 'rebase'
                          ? done
                              ? m.desktop_git_rebased_branch({ target, source })
                              : m.desktop_workspace_rebase_branches({ target, source })
                          : done
                            ? strategy === 'squash'
                                ? m.desktop_workspace_squashed_branches({ source, target })
                                : m.desktop_workspace_merged_branches({ source, target })
                            : m.desktop_workspace_merge_branches({ source, target })}
                </span>
            }
        >
            {!result && (loading || listing || checkoutBranch) && (
                <FormField layout="vertical">
                    <FormField.Label>
                        <Text variant="xs" weight="medium">
                            {direction === 'from'
                                ? m.desktop_workspace_source_branch()
                                : m.desktop_workspace_destination_branch()}
                        </Text>
                    </FormField.Label>
                    <Button
                        ref={pickerAnchor}
                        contentClassName={styles.branchValue}
                        variant="bordered"
                        fullWidth
                        aria-label={
                            direction === 'from'
                                ? m.desktop_workspace_source_branch()
                                : m.desktop_workspace_destination_branch()
                        }
                        aria-haspopup="listbox"
                        aria-expanded={pickerOpen}
                        isDisabled={isWorking || choices.length === 0}
                        onPress={() => setPickerOpen(true)}
                    >
                        <span className={styles.branchLabel}>
                            {choice?.label ??
                                (loading
                                    ? m.desktop_workspace_loading_branches()
                                    : m.desktop_workspace_select_a_branch())}
                        </span>
                        <ChevronDown aria-hidden="true" />
                    </Button>
                    {pickerOpen && (
                        <PickerPopover
                            anchor={pickerAnchor.current}
                            width="trigger"
                            options={choices}
                            selectedIds={selected ? [selected] : []}
                            aria-label={
                                direction === 'from'
                                    ? m.desktop_workspace_source_branch()
                                    : m.desktop_workspace_destination_branch()
                            }
                            placeholder={m.desktop_workspace_filter_branches()}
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
                                {m.desktop_conversation_no_branch_commits()}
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
                    <SummaryGroup title={m.desktop_workspace_commits()} headingInset={false}>
                        <Card variant="filled" padding="xs" className={styles.previewStatus}>
                            {!preview ? (
                                <Spinner size="xs" aria-label={m.desktop_workspace_comparing_branches()} />
                            ) : (
                                <Text variant="sm" color="secondary" role="status">
                                    {m.desktop_commit_preview_unavailable()}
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
                            ? result.state === 'conflicts' && result.operation === 'rebase'
                                ? m.desktop_workspace_rebase_paused_at({ target: result.target })
                                : m.desktop_workspace_merge_paused_at({ target: result.target })
                            : `${result.conflicts} ${result.conflicts === 1 ? 'conflict' : 'conflicts'} in ${result.target}`}
                    </Text>
                    <Text color="secondary" variant="xs" select="text">
                        {result.targetPath}
                    </Text>
                    {result.state === 'sync-conflicts' && (
                        <Text color="secondary" variant="xs">
                            {m.desktop_git_finish_merge_for_sync()}
                        </Text>
                    )}
                    {result.state === 'conflicts' && result.operation !== 'rebase' && (
                        <Text color="secondary" variant="xs">
                            {m.desktop_git_finish_or_abort_merge()}
                        </Text>
                    )}
                    {result.state === 'conflicts' && result.operation === 'rebase' && (
                        <Text color="secondary" variant="xs">
                            {result.conflicts > 0
                                ? m.desktop_workspace_resolve_the_conflicts_and_continue_the_rebase_in_this_checkout()
                                : m.desktop_workspace_continue_the_rebase_in_this_checkout()}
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
                            <Button {...primary} truncate autoFocus={!protectedDestination} />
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
                            {result.operation === 'rebase'
                                ? m.desktop_workspace_abort_rebase()
                                : m.desktop_workspace_abort_merge()}
                        </Button>
                    )}
                    {/* No Cancel or Done: the window's close button and Escape already close it. */}
                </div>
            )}
        </DialogLayout>
    );
});
