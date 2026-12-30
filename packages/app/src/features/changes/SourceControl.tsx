import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { pullRequestKey } from '../ciRuns/pullRequestCi';
import { useCiRuns } from '../ciRuns/useCiRuns';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import { createRepositoryButton } from './changesActions';
import { mergeChatPullRequestRows, useChatPullRequests } from './chatPullRequests';
import { forgeWords } from './forgeWords';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { SourceControlStatus, useSourceControlRepository } from './SourceControlStatus';
import styles from './SourceControlStatus.module.css';

import type { ChatId, GitStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { useFolderGit } from '../openWith';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceFacts } from './gitFacts';

export function hasOwnCommits(status: GitStatus | undefined): boolean {
    if (status?.isRepository !== true || status.head.kind !== 'branch') return false;
    const { base, head } = status;
    return base.state === 'ready' && base.ahead > 0 && base.name !== head.name && base.name !== `origin/${head.name}`;
}

/** The branch, Sync, pull requests and repository access shared by Info and Changes. */
export const SourceControl = observer(function SourceControl({
    facts,
    place,
    git,
    projectId,
    chatId,
    className,
    fallback,
    pickerKey,
    onPullRequestOpen,
    groupRole = true,
    renderGroup,
}: {
    facts?: PlaceFacts;
    place: Place;
    git: ReturnType<typeof useFolderGit>;
    projectId: string;
    chatId?: ChatId;
    className?: string;
    fallback?: ReactNode;
    pickerKey?: string;
    onPullRequestOpen?: () => void;
    groupRole?: boolean;
    renderGroup?: (content: ReactNode) => ReactNode;
}) {
    const transport = usePlaceTransport();
    const histories = branchPullRequestsOf(transport);
    const { folder, workspace } = place;
    const workspaceId = workspace?.id;
    const status = facts?.status.value;
    const currentBranch =
        !git?.gone && status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;
    const historyBranch =
        currentBranch ??
        (git?.gone && workspace ? histories.workspaceHistoryBranch(projectId, workspace, git) : undefined);
    const history = useBranchPullRequests(
        historyBranch ? { projectId, folderId: folder.id, branch: historyBranch } : undefined
    );
    const pr = currentBranch && facts?.pr?.head === currentBranch ? facts.pr : undefined;
    const prStale = facts?.pullRequest.stale ?? false;
    const generation = facts?.generation;
    const gone = Boolean(git?.gone);

    useEffect(() => {
        if (workspaceId && git && !git.gone) {
            histories.rememberWorkspaceBranch(projectId, workspaceId, git.detached ? null : (git.branch ?? null));
        }
    }, [histories, projectId, workspaceId, git]);

    // Live branches share current PRs and generation refreshes through GitFacts; archived worktrees still refresh here.
    const priorRead = useRef({ history, generation });
    useEffect(() => {
        const before = priorRead.current;
        priorRead.current = { history, generation };
        if (gone && history && before.history === history && before.generation !== generation)
            void history.refresh(true);
    }, [gone, history, generation]);

    const rows = pullRequestRows(history?.pullRequests ?? [], history?.stale ?? false, pr, prStale);
    const hasOpenPullRequest = rows.some(row => row.state === 'open' || row.state === 'draft');
    const { items: linked, unlink } = useChatPullRequests({ projectId, chatId, refreshKey: generation });
    const displayRows = mergeChatPullRequestRows(rows, linked, url => void unlink(url));
    const followed = new Set(
        useCiRuns(projectId, chatId).flatMap(({ kind, url }) => (kind === 'checks' ? pullRequestKey(url) : []))
    );
    const gitlab =
        facts?.provider === 'gitlab' || history?.value?.provider === 'gitlab' ? ('gitlab' as const) : undefined;
    const controls = useSourceControlRepository(projectId, place, facts, git, gitlab);
    const needsSetup = facts?.access === 'no_gh' || facts?.access === 'not_signed_in';
    const showGitHubAccess = !git?.gone && controls.remote?.provider === 'GitHub';
    const showGitLabSetup = !git?.gone && gitlab !== undefined && needsSetup;
    const hasAccessAction = showGitLabSetup || (showGitHubAccess && (needsSetup || facts?.access === 'grant_required'));
    const showStatus =
        historyBranch !== undefined ||
        (!git?.gone &&
            (status?.isRepository === true || createRepositoryButton(status, workspaceId, false) !== undefined));

    if (!showStatus && !hasAccessAction && !fallback && !displayRows.length) return null;

    const words = forgeWords(gitlab);
    const reading = history && history.value === undefined && history.error === undefined;
    const failed = history?.error !== undefined && history.value === undefined;
    const readNotice =
        facts &&
        !git?.gone &&
        !displayRows.length &&
        hasOwnCommits(status) &&
        !needsSetup &&
        facts.access !== 'grant_required'
            ? !facts.pullRequest.settled || reading
                ? m.desktop_git_requests_reading({ request: words.request })
                : failed || (facts.pullRequest.error !== undefined && facts.pullRequest.value === undefined)
                  ? m.desktop_git_requests_read_failed({ request: words.request })
                  : undefined
            : undefined;

    const content = (
        <div
            className={cn(styles.section, className)}
            role={groupRole ? 'group' : undefined}
            aria-label={groupRole ? m.desktop_workspace_source_control() : undefined}
        >
            {facts && showStatus ? (
                <SourceControlStatus
                    facts={facts}
                    place={place}
                    git={git}
                    controls={controls}
                    archivedBranch={historyBranch}
                    pickerKey={pickerKey}
                    hasOpenPullRequest={hasOpenPullRequest}
                    showPullRequestActions={!pr && !hasOpenPullRequest}
                />
            ) : (
                fallback
            )}
            <BranchPullRequestList
                key={JSON.stringify([projectId, folder.id, workspaceId, historyBranch])}
                projectId={projectId}
                rows={displayRows}
                isFollowed={row => followed.has(pullRequestKey(row.url))}
                provider={gitlab}
                onOpen={onPullRequestOpen}
            />
            {readNotice && (
                <Text variant="xs" color="secondary" role="status">
                    {readNotice}
                </Text>
            )}
            {facts && showGitHubAccess && (
                <GitHubAccessCard facts={facts} controller={controls.github}>
                    {needsSetup && <GitHubSetup facts={facts} />}
                </GitHubAccessCard>
            )}
            {facts && showGitLabSetup && <GitLabSetup facts={facts} />}
        </div>
    );

    return renderGroup ? renderGroup(content) : content;
});
