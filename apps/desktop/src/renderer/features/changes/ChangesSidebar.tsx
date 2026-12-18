import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowRight, Globe, Version } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { openEffects, useFolderGit } from '../openWith';
import { repositoryLink } from '../openWith/openTarget';
import { BranchPicker } from './BranchPicker';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { BranchStashEntry } from './BranchStash';
import { baseDisplayName, comparisonBaseLabel } from './baseName';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import styles from './ChangesSidebar.module.css';
import { CommitBox } from './CommitBox';
import { ComparisonBasePicker } from './ComparisonBasePicker';
import { CreatePullRequest } from './CreatePullRequest';
import { changeComparisonBase } from './changeComparisonBase';
import { createRepositoryButton } from './changesActions';
import { mergeChatPullRequestRows, useChatPullRequests } from './chatPullRequests';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { gitFactsOf, type PlaceFacts, placeRef } from './gitFacts';
import { accessHint } from './gitSummary';
import { RemoteMenu } from './RemoteMenu';

import type { ChatId, GitStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceChanges } from './PlaceChanges';

/** How the checked-out head is named: the branch, or the commit a detached head is at. Nothing until the status has been read, and for a folder that is no repository. */
export function headName(status: GitStatus | undefined): string | undefined {
    if (status?.isRepository !== true) return undefined;

    const { head } = status;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : head.name;
}

/**
 * The sidebar of the tab, at the right of the diffs: the checked-out branch, sync and comparison actions, the pull request, the stash of the current branch when it has one, and the commit box. The facts at the top open the menu
 * of Fetch, Pull and Push or Publish (`RemoteMenu`), and the pull request as the shared chip, or, while there is none, Create PR (`CreatePullRequest`), which creates a described pull request
 * once the branch is on origin. `toggle` is the button that hides the sidebar, at the end of its header.
 */
type ChangesSidebarProps = {
    model: PlaceChanges;
    place: Place;
    projectId: string;
    chatId?: ChatId;
    toggle: ReactNode;
    floating?: boolean;
};

const ComparisonBaseControl = observer(function ComparisonBaseControl({
    facts,
    disabled,
}: {
    facts: PlaceFacts;
    disabled: boolean;
}) {
    const root = useRootStore();
    const [open, setOpen] = useState(false);
    const anchorRef = useRef<HTMLButtonElement>(null);
    const base = facts.base;
    const selectedBase = base && 'name' in base ? base.name : undefined;
    const label = comparisonBaseLabel(base, facts.status.loading);

    return (
        <>
            <Button
                ref={anchorRef}
                variant="filling"
                color="secondary"
                size="xs"
                fullWidth
                className={styles.baseTrigger}
                contentClassName={styles.baseContent}
                isDisabled={disabled || facts.changingBase}
                aria-label={m.desktop_workspace_comparison_base()}
                aria-haspopup="listbox"
                aria-expanded={open}
                tooltip={m.desktop_git_change_base()}
                tooltipPlacement="bottom"
                onPress={() => setOpen(wasOpen => !wasOpen)}
            >
                {facts.changingBase ? (
                    <Spinner size="xs" aria-hidden="true" />
                ) : (
                    <ArrowRight aria-hidden="true" className={styles.baseArrow} />
                )}
                <Text variant="xs" weight="medium" truncate className={styles.baseLabel} title={label}>
                    {label}
                </Text>
                <Text variant="xs" color="secondary" className={styles.baseSuffix}>
                    {m.desktop_workspace_base_label()}
                </Text>
            </Button>
            {open && (
                <ComparisonBasePicker
                    facts={facts}
                    selected={selectedBase}
                    anchor={anchorRef.current}
                    onClose={() => setOpen(false)}
                    onPick={nextBase => {
                        setOpen(false);
                        void changeComparisonBase(root, facts, nextBase);
                    }}
                />
            )}
        </>
    );
});

export function ChangesSidebar(props: ChangesSidebarProps) {
    return <NativeChangesSidebar {...props} />;
}

const NativeChangesSidebar = observer(function NativeChangesSidebar({
    model,
    place,
    projectId,
    chatId,
    toggle,
    floating = false,
}: ChangesSidebarProps) {
    const { facts } = model;
    const git = useFolderGit(projectId, place.folder.id, place.workspace);
    const transport = usePlaceTransport();
    const histories = branchPullRequestsOf(transport);
    const status = facts.status.value;
    const currentBranch =
        !git?.gone && status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;
    const historyBranch =
        currentBranch ??
        (git?.gone && place.workspace ? histories.workspaceHistoryBranch(projectId, place.workspace, git) : undefined);
    const branch = git?.gone ? historyBranch : headName(status);
    const branchName = git?.gone
        ? historyBranch
        : status?.isRepository === true && status.head.kind !== 'detached'
          ? status.head.name
          : undefined;
    const selectedBase = facts.base && 'name' in facts.base ? facts.base.name : undefined;
    const showBase =
        branchName === undefined || selectedBase === undefined || baseDisplayName(selectedBase) !== branchName;
    const canPickBranch =
        !git?.gone && branch !== undefined && status?.isRepository === true && status.head.kind !== 'unborn';
    const workspaceId = place.workspace?.id;
    useEffect(() => {
        if (workspaceId && git && !git.gone) {
            histories.rememberWorkspaceBranch(projectId, workspaceId, git.detached ? null : (git.branch ?? null));
        }
    }, [histories, projectId, workspaceId, git]);
    const history = useBranchPullRequests(
        historyBranch ? { projectId, folderId: place.folder.id, branch: historyBranch } : undefined
    );
    const pr = currentBranch && facts.pr?.head === currentBranch ? facts.pr : undefined;
    const repo = facts.repo;
    const prStale = facts.pullRequest.stale;
    // The open PR can be discovered before the separately cached history catches up.
    useEffect(() => {
        if (history && repo && pr && !prStale) history.noteCurrent(repo, pr);
    }, [history, repo, pr, prStale]);
    const rows = pullRequestRows(history?.pullRequests ?? [], history?.stale ?? false, pr, facts.pullRequest.stale);
    const hasOpen = rows.some(row => row.state === 'open' || row.state === 'draft');
    const { items: linkedPullRequests, unlink: unlinkPullRequest } = useChatPullRequests({
        projectId,
        chatId,
        refreshKey: facts.generation,
    });
    const displayRows = mergeChatPullRequestRows(rows, linkedPullRequests, url => void unlinkPullRequest(url));
    // A repository on a GitLab host (GitLab.com, or a self-managed host the user added) has merge requests, read through `glab`: the daemon says so, whatever the host's name.
    const gitlab =
        facts.provider === 'gitlab' || history?.value?.provider === 'gitlab' ? ('gitlab' as const) : undefined;
    const hint = accessHint(facts.access, facts.repo, gitlab);
    // A folder that is no repository gets the sync button too, in its state that makes one.
    const offersRepository = !git?.gone && createRepositoryButton(status, workspaceId, false) !== undefined;
    const repository = repositoryLink(git);
    const host = repository && new URL(repository).hostname;
    const provider = gitlab
        ? 'GitLab'
        : host === 'github.com'
          ? 'GitHub'
          : host === 'gitlab.com'
            ? 'GitLab'
            : undefined;
    const refreshAccess = useCallback(() => gitFactsOf(transport).refresh(facts.key), [transport, facts.key]);
    const github = useGitHubRepositoryAccess({
        transport,
        projectId,
        place: placeRef(facts.key),
        onAccessChanged: refreshAccess,
        enabled: provider === 'GitHub' && !git?.gone,
    });

    const priorRead = useRef({ history, generation: facts.generation });
    // Git writes and run completion refresh these facts, including a PR created outside Clowdy.
    useEffect(() => {
        const before = priorRead.current;
        priorRead.current = { history, generation: facts.generation };
        if (history && before.history === history && before.generation !== facts.generation) void history.refresh(true);
    }, [history, facts.generation]);

    return (
        <Panel
            side="right"
            className={cn(styles.sidebar, floating && styles.floating)}
            aria-label={m.desktop_workspace_changes_sidebar()}
        >
            <PanelHeader>
                <Text weight="medium" truncate>
                    {m.desktop_workspace_source_control()}
                </Text>
                {toggle && <PanelHeader.Actions>{toggle}</PanelHeader.Actions>}
            </PanelHeader>

            <Scrollable className={styles.body} contentClass={styles.bodyContent}>
                {(branch !== undefined ||
                    displayRows.length > 0 ||
                    hint ||
                    status?.isRepository === true ||
                    offersRepository) && (
                    <div className={styles.facts}>
                        {branch !== undefined && (
                            <div className={styles.branchCard}>
                                <Version aria-hidden="true" className={styles.branchIcon} />
                                <div className={styles.branchRows}>
                                    {canPickBranch ? (
                                        <>
                                            <BranchPicker
                                                facts={facts}
                                                label={branch}
                                                compact
                                                repository={repository ? { url: repository, provider } : undefined}
                                            />
                                            {showBase && (
                                                <ComparisonBaseControl facts={facts} disabled={facts.switching} />
                                            )}
                                        </>
                                    ) : (
                                        <div className={styles.fallbackBranchRow}>
                                            <Text weight="medium" truncate title={branch} className={styles.branchName}>
                                                {branch}
                                            </Text>
                                            {branchName !== undefined && (
                                                <CopyButton
                                                    value={branchName}
                                                    size="xs"
                                                    variant="filling"
                                                    color="secondary"
                                                    aria-label={m.desktop_workspace_copy_branch_name()}
                                                    tooltip={m.desktop_workspace_copy_branch_name()}
                                                    tooltipPlacement="bottom"
                                                />
                                            )}
                                            {repository && (
                                                <Button
                                                    size="xs"
                                                    variant="filling"
                                                    color="secondary"
                                                    iconOnly
                                                    aria-label={
                                                        provider
                                                            ? m.desktop_git_open_repository_provider({ provider })
                                                            : m.desktop_connections_open_repository_in_browser()
                                                    }
                                                    tooltip={
                                                        provider
                                                            ? m.desktop_git_open_on_provider({ provider })
                                                            : m.desktop_connections_open_repository_in_browser()
                                                    }
                                                    tooltipPlacement="bottom"
                                                    onPress={() => openEffects.openUrl(repository)}
                                                >
                                                    {provider === 'GitHub' ? (
                                                        <Github size={14} aria-hidden="true" />
                                                    ) : provider === 'GitLab' ? (
                                                        <Gitlab size={14} aria-hidden="true" />
                                                    ) : (
                                                        <Globe size={14} aria-hidden="true" />
                                                    )}
                                                </Button>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                        {!git?.gone && (
                            <RemoteMenu
                                facts={facts}
                                checkoutBranch={git?.checkoutBranch}
                                folderPath={place.folder.path}
                                model={model}
                                github={provider === 'GitHub' ? github : undefined}
                            />
                        )}
                        {!git?.gone && !offersRepository && !pr && !hasOpen && <CreatePullRequest facts={facts} />}
                        <BranchPullRequestList key={historyBranch} rows={displayRows} provider={gitlab} />
                        {!git?.gone && provider === 'GitHub' && (
                            <GitHubAccessCard facts={facts} controller={github}>
                                {(facts.access === 'no_gh' || facts.access === 'not_signed_in') && (
                                    <GitHubSetup facts={facts} />
                                )}
                            </GitHubAccessCard>
                        )}
                        {!git?.gone && gitlab && (facts.access === 'no_gh' || facts.access === 'not_signed_in') && (
                            <GitLabSetup facts={facts} />
                        )}
                    </div>
                )}

                {!git?.gone && currentBranch !== undefined && <BranchStashEntry facts={facts} branch={currentBranch} />}

                {!git?.gone && <CommitBox model={model} place={place} />}
            </Scrollable>
        </Panel>
    );
});
