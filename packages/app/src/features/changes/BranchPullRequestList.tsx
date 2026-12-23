import { Button } from '@clowdy/components/Button';
import { GridList } from '@clowdy/components/List';
import { ChevronDown, ChevronRight } from '@clowdy/icons/8';
import { useState } from 'react';

import styles from './BranchPullRequestList.module.css';
import { partitionPullRequests } from './branchPullRequests';
import { forgeWords } from './forgeWords';
import { PullRequestChip } from './PullRequestChip';

import type { GitChecks, GitPullRequest, GitPullRequestSummary } from '@clowdy/protocol';

export interface PullRequestRow extends GitPullRequestSummary {
    checks?: GitChecks;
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

        return {
            ...latest,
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
    rows,
    provider,
    onOpen,
}: {
    rows: readonly PullRequestRow[];
    /** `gitlab` for merge requests. */
    provider?: 'gitlab';
    onOpen?: () => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const { visible, archived } = partitionPullRequests(rows);
    if (!rows.length) return null;

    const words = forgeWords(provider);
    const row = (pr: PullRequestRow) => (
        <PullRequestChip
            key={pr.url}
            pr={pr}
            stale={pr.stale}
            statusUnknown={pr.statusUnknown}
            provider={pr.provider === 'gitlab' ? 'gitlab' : pr.provider === 'github' ? undefined : provider}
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
                <GridList size="sm" aria-label={m.desktop_git_requests_list({ request: words.Request })}>
                    {visible.map(row)}
                </GridList>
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
                        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                        {m.desktop_git_archived_requests({ type: words.short })}
                    </Button>
                    {expanded && (
                        <GridList
                            size="sm"
                            aria-label={m.desktop_git_branch_archived_requests({ request: words.request })}
                        >
                            {archived.map(row)}
                        </GridList>
                    )}
                </>
            )}
        </div>
    );
}

import * as m from '@clowdy/i18n/messages';
