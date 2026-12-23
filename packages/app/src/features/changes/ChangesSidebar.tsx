import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useFolderGit } from '../openWith';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { BranchStashEntry } from './BranchStash';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import styles from './ChangesSidebar.module.css';
import { CommitBox } from './CommitBox';
import { CreatePullRequest } from './CreatePullRequest';
import { createRepositoryButton } from './changesActions';
import { mergeChatPullRequestRows, useChatPullRequests } from './chatPullRequests';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { accessHint } from './gitSummary';
import { SourceControlStatus, useSourceControlRepository } from './SourceControlStatus';

import type { ChatId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceChanges } from './PlaceChanges';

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
    const controls = useSourceControlRepository(facts, git, gitlab);
    const provider = controls.remote?.provider;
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
                {(historyBranch !== undefined ||
                    (!git?.gone && (status?.isRepository === true || offersRepository || hint)) ||
                    displayRows.length > 0) && (
                    <div className={styles.facts}>
                        <SourceControlStatus
                            facts={facts}
                            place={place}
                            git={git}
                            controls={controls}
                            archivedBranch={historyBranch}
                        />
                        {!git?.gone && !offersRepository && !pr && !hasOpen && <CreatePullRequest facts={facts} />}
                        <BranchPullRequestList key={historyBranch} rows={displayRows} provider={gitlab} />
                        {!git?.gone && provider === 'GitHub' && (
                            <GitHubAccessCard facts={facts} controller={controls.github}>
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
