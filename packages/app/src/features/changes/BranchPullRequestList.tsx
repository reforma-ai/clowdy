import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight } from '@clowdy/icons/8';
import { useState } from 'react';

import styles from './BranchPullRequestList.module.css';
import { partitionPullRequests } from './branchPullRequests';
import { forgeWords } from './forgeWords';
import { PullRequestChip } from './PullRequestChip';
import { SourceControlCiCard } from './SourceControlCiCard';

import type { ChatCiRun, ChatId, GitChecks, GitPullRequest, GitPullRequestSummary, ProjectId } from '@clowdy/protocol';

export interface PullRequestRow extends GitPullRequestSummary {
    checks?: GitChecks;
    ciRun?: ChatCiRun;
    stale: boolean;
    statusUnknown?: boolean;
    provider?: 'github' | 'gitlab';
    sourceLabel?: string;
    triagePausedReason?: string;
    onUnlink?: () => void;
}

/** The current PR supplies its existing CI summary; history owns the other rows. */
export function pullRequestRows(
    history: readonly GitPullRequestSummary[],
    stale: boolean,
    current: GitPullRequest | undefined,
    currentStale: boolean
): PullRequestRow[] {
    const rows: PullRequestRow[] = history.map(pr => {
        const matches = current?.number === pr.number && current.url === pr.url;
        const latest = matches && current.updatedAt > pr.updatedAt ? current : pr;
        const commitCount = latest.commitCount ?? (matches ? current.commitCount : undefined);

        return {
            ...latest,
            ...(commitCount !== undefined && { commitCount }),
            ...(matches && { checks: current.checks }),
            stale: matches && !currentStale ? false : stale,
        };
    });

    // A PR can appear in the current branch read just before the history is refreshed.
    if (current && !rows.some(pr => pr.url === current.url)) {
        rows.push({ ...current, stale: currentStale });
    }

    return rows;
}

export function BranchPullRequestList({
    projectId,
    chatId,
    rows,
    ciRuns = [],
    isFollowed,
    provider,
    onOpen,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    rows: readonly PullRequestRow[];
    /** Standalone chat CI runs that are not attached to a PR row (push workflows, watched runs, or unlinked checks). */
    ciRuns?: readonly ChatCiRun[];
    /** Whether the chat shows the CI of this one, which keeps it out of the archive. */
    isFollowed?: (row: PullRequestRow) => boolean;
    /** `gitlab` for merge requests. */
    provider?: 'gitlab';
    onOpen?: () => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const { visible, archived } = partitionPullRequests(rows, isFollowed);

    if (!rows.length && !ciRuns.length) return null;

    const words = forgeWords(provider);
    const providerOf = (pr: PullRequestRow) =>
        pr.provider === 'gitlab' ? 'gitlab' : pr.provider === 'github' ? undefined : provider;
    const row = (pr: PullRequestRow) => (
        <PullRequestChip
            key={pr.url}
            projectId={projectId}
            chatId={chatId}
            pr={pr}
            stale={pr.stale}
            statusUnknown={pr.statusUnknown}
            provider={providerOf(pr)}
            sourceLabel={pr.sourceLabel}
            triagePausedReason={pr.triagePausedReason}
            onOpen={onOpen}
            onUnlink={pr.onUnlink}
        />
    );

    return (
        <div
            className={styles.list}
            role="group"
            aria-label={m.desktop_git_branch_requests({ request: words.request })}
        >
            {visible.length > 0 && (
                <div
                    className={styles.cards}
                    role="list"
                    aria-label={m.desktop_git_requests_list({ request: words.Request })}
                >
                    {visible.map(row)}
                </div>
            )}
            {ciRuns.length > 0 && (
                <div className={styles.cards} role="list" aria-label={m.desktop_ci_runs_list()}>
                    {ciRuns.map(run => (
                        <SourceControlCiCard
                            key={run.id}
                            projectId={projectId}
                            chatId={chatId}
                            run={run}
                            onOpen={onOpen}
                        />
                    ))}
                </div>
            )}
            {archived.length > 0 && (
                <>
                    <Button
                        size="xs"
                        variant="inline"
                        color="secondary"
                        className={styles.archive}
                        aria-expanded={expanded}
                        onPress={() => setExpanded(value => !value)}
                    >
                        {m.desktop_git_archived_requests({ type: words.short })}
                        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                    </Button>
                    {expanded && (
                        <div
                            className={styles.cards}
                            role="list"
                            aria-label={m.desktop_git_branch_archived_requests({ request: words.request })}
                        >
                            {archived.map(row)}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
