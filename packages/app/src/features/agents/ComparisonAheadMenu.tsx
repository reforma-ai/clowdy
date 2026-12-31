import { Menu, MenuItem, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowDownRight, ArrowUp, ArrowUpRight, ChevronRight, CommitPush } from '@clowdy/icons/14';
import { Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { branchMergeOptions, openBranchMergeDialog } from '../changes/BranchMergeDialog';
import { CreatePullRequest, usePullRequestCreation } from '../changes/CreatePullRequest';
import { remoteActions } from '../changes/changesActions';
import { showGitFailure } from '../changes/GitFailureDialog';
import { gitFactsOf, type PlaceFacts } from '../changes/gitFacts';
import { GitHubMenuSubmenu, OpenPullRequestMenuItem, pushTargetOf, RemoteActionMenuItem } from '../changes/RemoteMenu';
import { useSourceControlRepository } from '../changes/SourceControlStatus';
import { useGitFacts } from '../changes/useGitFacts';
import { useRemoteActions } from '../changes/useRemoteActions';
import { useFolderGit } from '../openWith';
import { openWorktreeWorkspace } from './openWorktreeWorkspace';

import type { ChatWorkspace, GitPullRequestSummary, ProjectFolder, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';

export interface ComparisonAheadMenuTarget {
    projectId: ProjectId;
    folder: ProjectFolder;
    transport: Transport;
    main?: boolean;
    workspace?: ChatWorkspace;
    worktreePath?: string;
    checkoutBranch?: string;
    openRequest?: GitPullRequestSummary;
    onOpenChange?: (open: boolean) => void;
}

function PendingMenu({ onClose }: { onClose: () => void }) {
    return (
        <Menu
            aria-label={m.desktop_workspace_source_control_actions()}
            size="sm"
            width={240}
            autoFocus
            onAction={onClose}
        >
            <MenuItem
                id="push"
                icon={<ArrowUp />}
                text={m.desktop_workspace_push_origin_text()}
                endAffix={<Spinner size="xxs" aria-hidden="true" />}
                isDisabled
            />
            <MenuSeparator />
            <MenuItem id="merge-from" icon={<ArrowDownRight />} text={m.desktop_git_merge_from_branch()} isDisabled />
            <MenuItem id="merge-into" icon={<ArrowUpRight />} text={m.desktop_git_merge_into_branch()} isDisabled />
        </Menu>
    );
}

const ComparisonAheadMenuLoaded = observer(function ComparisonAheadMenuLoaded({
    target,
    place,
    facts,
    onClose,
}: {
    target: ComparisonAheadMenuTarget;
    place: Place;
    facts: PlaceFacts;
    onClose: () => void;
}) {
    const { projectId, folder, transport, checkoutBranch } = target;
    const remote = useRemoteActions(facts);
    const git = useFolderGit(projectId, folder.id, place.workspace);
    const controls = useSourceControlRepository(projectId, place, facts, git, facts.provider);
    const status = facts.status.value;
    const statusSettled = facts.status.settled;
    const current = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    const repository = controls.remote?.url;
    const provider = controls.remote?.provider;
    const githubRepository =
        status?.isRepository === true && status.origin && provider === 'GitHub' && repository
            ? { url: repository, access: controls.github }
            : undefined;
    const accessSwitching = githubRepository?.access.switching !== undefined;
    const requestActions = usePullRequestCreation({
        facts,
        inline: !!githubRepository,
        accessSwitching,
    });
    const creating = facts.creatingPullRequest;
    const loadingGit = git === undefined;
    const loadingPullRequest = !facts.status.settled || !facts.pullRequest.settled;
    const pr = facts.pr;
    const openRequest =
        target.openRequest ??
        (pr?.head === current && (pr?.state === 'open' || pr?.state === 'draft') ? pr : undefined);
    const showPullRequestActions = !pr && !openRequest;
    const pushAction = status ? remoteActions(status, facts.switching).find(action => action.id === 'push') : undefined;
    const showGitLabLoading =
        !githubRepository &&
        showPullRequestActions &&
        loadingPullRequest &&
        status?.isRepository === true &&
        status.origin &&
        (provider === 'GitLab' || facts.provider === 'gitlab');

    const run = (key: string) => {
        if (key === 'push') {
            const pushTarget = pushTargetOf(facts);
            if (!pushTarget) return;
            onClose();
            const release = gitFactsOf(transport).observe(facts.key);
            const progressLabel = m.desktop_workspace_pushing_origin();
            const progress = toast.progress({
                title: progressLabel,
                icon: CommitPush,
                initialValue: null,
            });
            void remote
                .push(pushTarget, { report: false })
                .then(outcome => {
                    if (!outcome.ok) {
                        showGitFailure('Git operation failed', outcome.failure, undefined, transport);
                    }
                })
                .finally(() => {
                    progress.close();
                    release();
                });
        } else if (key === 'merge-from' || key === 'merge-into') {
            const options = branchMergeOptions(facts, transport, checkoutBranch);
            if (options && !facts.switching && !creating) {
                onClose();
                openBranchMergeDialog({ ...options, direction: key === 'merge-from' ? 'from' : 'into' });
            }
        }
    };

    return (
        <Menu
            aria-label={m.desktop_workspace_source_control_actions()}
            size="sm"
            width={240}
            autoFocus
            onAction={key => run(String(key))}
        >
            {pushAction ? (
                <RemoteActionMenuItem action={pushAction} facts={facts} remote={remote} creating={creating} />
            ) : (
                <MenuItem
                    id="push"
                    icon={<ArrowUp />}
                    text={m.desktop_workspace_push_origin_text()}
                    endAffix={!statusSettled ? <Spinner size="xxs" aria-hidden="true" /> : undefined}
                    isDisabled
                />
            )}
            {githubRepository ? (
                <GitHubMenuSubmenu
                    githubRepository={githubRepository}
                    remoteBusy={remote.busy}
                    creating={creating}
                    showPullRequestActions={showPullRequestActions}
                    requestActions={requestActions}
                    openRequest={openRequest}
                    loadingPullRequest={showPullRequestActions ? loadingPullRequest : false}
                    onAction={onClose}
                />
            ) : openRequest ? (
                <OpenPullRequestMenuItem request={openRequest} onAction={onClose} />
            ) : showGitLabLoading ? (
                <SubmenuTrigger>
                    <MenuItem
                        id="create-pull-request"
                        icon={<Gitlab size={14} aria-hidden="true" />}
                        text="GitLab"
                        endAffix={<ChevronRight aria-hidden="true" />}
                    />
                    <Popover spacing="xs" width={240}>
                        <Menu aria-label="GitLab" size="sm">
                            <MenuItem
                                id="loading-pull-request"
                                icon={<Spinner size="xxs" aria-hidden="true" />}
                                text={m.desktop_loading_details()}
                                isDisabled
                            />
                        </Menu>
                    </Popover>
                </SubmenuTrigger>
            ) : (
                !loadingGit &&
                showPullRequestActions && (
                    <CreatePullRequest actions={requestActions} inline={false} onAction={onClose} />
                )
            )}
            <MenuSeparator />
            <MenuItem
                id="merge-from"
                icon={<ArrowDownRight />}
                text={m.desktop_git_merge_from_branch()}
                isDisabled={!statusSettled || current === undefined || facts.switching || creating}
            />
            <MenuItem
                id="merge-into"
                icon={<ArrowUpRight />}
                text={m.desktop_git_merge_into_branch()}
                isDisabled={!statusSettled || current === undefined || facts.switching || creating}
            />
        </Menu>
    );
});

const ComparisonAheadMenuObserved = observer(function ComparisonAheadMenuObserved({
    target,
    place,
    onClose,
}: {
    target: ComparisonAheadMenuTarget;
    place: Place;
    onClose: () => void;
}) {
    const facts = useGitFacts(target.projectId, place, target.transport);

    if (!facts) return <PendingMenu onClose={onClose} />;

    return <ComparisonAheadMenuLoaded target={target} place={place} facts={facts} onClose={onClose} />;
});

/** Lazy action menu opened from a worktree's ahead-of-base or unpushed commit badge (`↑ N`). */
export function ComparisonAheadMenu({ target, onClose }: { target: ComparisonAheadMenuTarget; onClose: () => void }) {
    const { projectId, folder, transport, main, workspace, worktreePath } = target;
    const [resolvedWorkspace, setResolvedWorkspace] = useState<ChatWorkspace | undefined>(workspace);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;

    useEffect(() => {
        setResolvedWorkspace(workspace);
        if (main || workspace || !worktreePath) return;

        let active = true;
        void openWorktreeWorkspace(transport, projectId, folder.id, worktreePath)
            .then(selected => {
                if (!active) return;
                if (!selected.ready) {
                    toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() });
                    closeRef.current();
                    return;
                }
                setResolvedWorkspace(selected);
            })
            .catch(error => {
                if (!active) return;
                toast.error({
                    message: error instanceof Error ? error.message : m.desktop_conversation_couldn_t_open_this_path(),
                });
                closeRef.current();
            });

        return () => {
            active = false;
        };
    }, [main, workspace, worktreePath, transport, projectId, folder.id]);

    const place: Place | undefined = main
        ? { folder }
        : resolvedWorkspace
          ? { folder, workspace: resolvedWorkspace }
          : undefined;

    return (
        <PlaceTransportProvider value={transport}>
            {place ? (
                <ComparisonAheadMenuObserved target={target} place={place} onClose={onClose} />
            ) : (
                <PendingMenu onClose={onClose} />
            )}
        </PlaceTransportProvider>
    );
}
