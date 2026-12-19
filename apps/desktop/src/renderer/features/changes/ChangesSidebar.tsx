import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown, ArrowUp, ChevronDown } from '@clowdy/icons/8';
import { Globe } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { openEffects, useFolderGit } from '../openWith';
import { BranchPicker } from './BranchPicker';
import branchStyles from './BranchPicker.module.css';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { BranchStashEntry } from './BranchStash';
import { baseDisplayName, comparisonBaseLabel } from './baseName';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import styles from './ChangesSidebar.module.css';
import { CommitBox } from './CommitBox';
import { ComparisonBaseContent } from './ComparisonBasePicker';
import { CreatePullRequest } from './CreatePullRequest';
import { changeComparisonBase } from './changeComparisonBase';
import { commitsWords, createRepositoryButton } from './changesActions';
import { mergeChatPullRequestRows, useChatPullRequests } from './chatPullRequests';
import { resolveRemoteRepository } from './forgeWords';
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

const ComparisonBaseControl = observer(function ComparisonBaseControl({ facts }: { facts: PlaceFacts }) {
    const root = useRootStore();
    const [isOpen, setIsOpen] = useState(false);

    const base = facts.base;
    const selectedBase = base && 'name' in base ? base.name : undefined;
    const baseLabel = comparisonBaseLabel(base, facts.status.loading);
    const label = `${m.desktop_workspace_comparison_base()}: ${baseLabel}`;

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                color="secondary"
                size="xs"
                className={branchStyles.trigger}
                contentClassName={branchStyles.content}
                isPending={facts.changingBase}
                isDisabled={facts.switching || facts.creatingPullRequest}
                spinnerPlacement="start"
                aria-label={label}
                tooltip={label}
                tooltipPlacement="bottom"
                tooltipDisabled={isOpen}
            >
                <Text weight="medium" truncate className={branchStyles.label}>
                    {baseLabel}
                </Text>
                <ChevronDown size={8} aria-hidden="true" className={branchStyles.chevron} />
            </Button>
            <Popover
                placement="bottom start"
                width={288}
                spacing="xs"
                aria-label={m.desktop_workspace_comparison_base()}
            >
                <ComparisonBaseContent
                    facts={facts}
                    selected={selectedBase}
                    onPick={nextBase => {
                        setIsOpen(false);
                        void changeComparisonBase(root, facts, nextBase);
                    }}
                />
            </Popover>
        </PopoverTrigger>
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
    const base = facts.base;
    const selectedBase = base && 'name' in base ? base.name : undefined;
    const baseLabel = comparisonBaseLabel(base, facts.status.loading);
    const ahead = base?.state === 'ready' ? base.ahead : 0;
    const behind = base?.state === 'ready' ? base.behind : 0;
    const currentDisplay = branchName ?? branch ?? '';
    const baseTooltip =
        ahead > 0 && behind > 0
            ? m.desktop_workspace_comparison_base_diverged({
                  current: currentDisplay,
                  base: baseLabel,
                  ahead: commitsWords(ahead),
                  behind: commitsWords(behind),
              })
            : behind > 0
              ? m.desktop_workspace_comparison_base_behind({
                    current: currentDisplay,
                    base: baseLabel,
                    behind: commitsWords(behind),
                })
              : ahead > 0
                ? m.desktop_workspace_comparison_base_ahead({
                      current: currentDisplay,
                      base: baseLabel,
                      ahead: commitsWords(ahead),
                  })
                : m.desktop_workspace_comparison_base();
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
    const remote = resolveRemoteRepository(git, gitlab);
    const repository = remote?.url;
    const provider = remote?.provider;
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
                {branch !== undefined && (
                    <div className={styles.branchRows}>
                        <div className={styles.branchField}>
                            <Text variant="sm" color="secondary" className={styles.fieldLabel}>
                                {m.desktop_branch_label()}
                            </Text>
                            {canPickBranch ? (
                                <BranchPicker
                                    facts={facts}
                                    label={branch}
                                    repository={repository ? { url: repository, provider } : undefined}
                                />
                            ) : (
                                <div className={styles.fallbackBranchRow}>
                                    <Text
                                        variant="sm"
                                        weight="medium"
                                        truncate
                                        title={branch}
                                        className={styles.branchName}
                                    >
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
                        {canPickBranch && showBase && (
                            <div className={styles.branchField}>
                                <Tooltip content={baseTooltip} placement="bottom" nonInteractiveTrigger>
                                    <span
                                        className={styles.baseLabelGroup}
                                        role="group"
                                        // biome-ignore lint/a11y/noNoninteractiveTabindex: The label group has a keyboard-accessible tooltip.
                                        tabIndex={0}
                                        aria-label={baseTooltip}
                                    >
                                        <Text variant="sm" color="secondary" className={styles.fieldLabel}>
                                            {m.desktop_workspace_base_label()}
                                        </Text>
                                        {(behind > 0 || ahead > 0) && (
                                            <span className={styles.baseCounts} aria-hidden="true">
                                                {behind > 0 && (
                                                    <span className={styles.baseCount} data-base-count="behind">
                                                        <ArrowDown size={8} />
                                                        {behind}
                                                    </span>
                                                )}
                                                {ahead > 0 && (
                                                    <span className={styles.baseCount} data-base-count="ahead">
                                                        <ArrowUp size={8} />
                                                        {ahead}
                                                    </span>
                                                )}
                                            </span>
                                        )}
                                    </span>
                                </Tooltip>
                                <ComparisonBaseControl facts={facts} />
                            </div>
                        )}
                    </div>
                )}

                {((!git?.gone && (status?.isRepository === true || offersRepository || hint)) ||
                    displayRows.length > 0) && (
                    <div className={styles.facts}>
                        {!git?.gone && (
                            <RemoteMenu
                                facts={facts}
                                checkoutBranch={git?.checkoutBranch}
                                protectedBranch={place.folder.settings?.baseBranch}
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
