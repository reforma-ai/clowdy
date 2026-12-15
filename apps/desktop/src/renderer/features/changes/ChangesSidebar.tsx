import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Globe, Version } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { openEffects, useFolderGit } from '../openWith';
import { repositoryLink } from '../openWith/openTarget';
import { BranchPicker } from './BranchPicker';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { BranchStashEntry } from './BranchStash';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import styles from './ChangesSidebar.module.css';
import viewStyles from './ChangesView.module.css';
import { CommitBox } from './CommitBox';
import { CreatePullRequest } from './CreatePullRequest';
import { createRepositoryButton } from './changesActions';
import { mergeChatPullRequestRows, useChatPullRequests } from './chatPullRequests';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { gitFactsOf, placeRef } from './gitFacts';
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
};

export function ChangesSidebar(props: ChangesSidebarProps) {
    return <NativeChangesSidebar {...props} />;
}

const NativeChangesSidebar = observer(function NativeChangesSidebar({
    model,
    place,
    projectId,
    chatId,
    toggle,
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
    const {
        items: linkedPullRequests,
        link: linkPullRequest,
        unlink: unlinkPullRequest,
        linking: linkingPullRequest,
        error: linkPullRequestError,
        clearError: clearLinkPullRequestError,
    } = useChatPullRequests({
        projectId,
        chatId,
        refreshKey: facts.generation,
    });
    const displayRows = mergeChatPullRequestRows(rows, linkedPullRequests, url => void unlinkPullRequest(url));
    const [linkingFormOpen, setLinkingFormOpen] = useState(false);
    const [linkUrl, setLinkUrl] = useState('');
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
        <Panel side="right" className={styles.sidebar} aria-label={m.desktop_workspace_changes_sidebar()}>
            <PanelHeader className={canPickBranch ? viewStyles.pickerHeader : undefined}>
                <div className={styles.branchControls}>
                    {canPickBranch ? (
                        <BranchPicker facts={facts} label={branch} />
                    ) : (
                        <span className={styles.branch}>
                            <Version aria-hidden="true" className={styles.branchIcon} />
                            <Text weight="medium" truncate title={branch}>
                                {branch ?? 'Changes'}
                            </Text>
                        </span>
                    )}
                    {branchName !== undefined && (
                        <CopyButton
                            className={styles.copy}
                            value={branchName}
                            size="xs"
                            variant="filling"
                            color="secondary"
                            aria-label={m.desktop_workspace_copy_branch_name()}
                            tooltip={m.desktop_workspace_copy_branch_name()}
                            tooltipPlacement="bottom"
                        />
                    )}
                </div>
                <PanelHeader.Actions>
                    {repository && (
                        <PanelHeader.Button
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
                                <Github size={14} />
                            ) : provider === 'GitLab' ? (
                                <Gitlab size={14} />
                            ) : (
                                <Globe size={14} />
                            )}
                        </PanelHeader.Button>
                    )}
                    {toggle}
                </PanelHeader.Actions>
            </PanelHeader>

            <Scrollable className={styles.body} contentClass={styles.bodyContent}>
                {(displayRows.length > 0 || hint || status?.isRepository === true || offersRepository) && (
                    <div className={styles.facts}>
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
                        {chatId &&
                            !git?.gone &&
                            !offersRepository &&
                            (status?.isRepository === true || displayRows.length > 0) &&
                            (linkingFormOpen ? (
                                <form
                                    className={styles.linkForm}
                                    onSubmit={event => {
                                        event.preventDefault();
                                        void linkPullRequest(linkUrl).then(ok => {
                                            if (!ok) return;
                                            setLinkUrl('');
                                            setLinkingFormOpen(false);
                                        });
                                    }}
                                >
                                    <div className={styles.linkRow}>
                                        <Input
                                            type="url"
                                            size="xs"
                                            variant="bordered"
                                            value={linkUrl}
                                            placeholder={m.desktop_git_link_pr_placeholder()}
                                            aria-label={m.desktop_git_link_pr()}
                                            onChange={(value: string) => {
                                                setLinkUrl(value);
                                                if (linkPullRequestError) clearLinkPullRequestError();
                                            }}
                                            onKeyDown={event => {
                                                if (event.key !== 'Escape') return;
                                                setLinkingFormOpen(false);
                                                setLinkUrl('');
                                                clearLinkPullRequestError();
                                            }}
                                        />
                                        <Button
                                            type="submit"
                                            size="xs"
                                            variant="filled"
                                            color="secondary"
                                            isDisabled={linkingPullRequest || linkUrl.trim() === ''}
                                        >
                                            {m.common_save()}
                                        </Button>
                                    </div>
                                    {linkPullRequestError && (
                                        <Text variant="xs" color="danger">
                                            {linkPullRequestError}
                                        </Text>
                                    )}
                                </form>
                            ) : (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    className={styles.linkTrigger}
                                    onPress={() => {
                                        clearLinkPullRequestError();
                                        setLinkingFormOpen(true);
                                    }}
                                >
                                    {m.desktop_git_link_pr()}
                                </Button>
                            ))}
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
