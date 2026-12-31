import { Button } from '@clowdy/components/Button';
import { GridList } from '@clowdy/components/List';
import { ChevronDown, ChevronRight } from '@clowdy/icons/8';
import { useEffect, useRef, useState } from 'react';

import { hasChecks } from '../ciRuns/ciRun';
import { PullRequestCiPopover } from '../ciRuns/PullRequestCiPopover';
import styles from './BranchPullRequestList.module.css';
import { partitionPullRequests } from './branchPullRequests';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { PullRequestChip } from './PullRequestChip';

import type { GitChecks, GitPullRequest, GitPullRequestSummary, ProjectId } from '@clowdy/protocol';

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
    rows,
    isFollowed,
    provider,
    onOpen,
}: {
    projectId: ProjectId;
    rows: readonly PullRequestRow[];
    /** Whether the chat shows the CI of this one, which keeps it out of the archive. */
    isFollowed?: (row: PullRequestRow) => boolean;
    /** `gitlab` for merge requests. */
    provider?: 'gitlab';
    onOpen?: () => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const [checksOf, setChecksOf] = useState<string>();
    /** The row whose checks are open: the popover stands at its edge, whatever is in the row. */
    const checksRow = useRef<Element | null>(null);
    const { visible, archived } = partitionPullRequests(rows, isFollowed);
    const checked = rows.find(pr => pr.url === checksOf && hasChecks(pr.checks));

    // A push takes the checks away, and an archived row itself: the popover has nothing to stand at, and is not to open again by itself.
    useEffect(() => {
        if (checksOf !== undefined && !(checked && checksRow.current?.isConnected)) setChecksOf(undefined);
    });
    if (!rows.length) return null;

    const words = forgeWords(provider);
    const providerOf = (pr: PullRequestRow) =>
        pr.provider === 'gitlab' ? 'gitlab' : pr.provider === 'github' ? undefined : provider;
    const row = (pr: PullRequestRow) => (
        <PullRequestChip
            key={pr.url}
            pr={pr}
            stale={pr.stale}
            statusUnknown={pr.statusUnknown}
            provider={providerOf(pr)}
            sourceLabel={pr.sourceLabel}
            triagePausedReason={pr.triagePausedReason}
            checksOpen={pr === checked}
            onOpen={onOpen}
            onShowChecks={button => {
                checksRow.current = button.closest('[role="row"]') ?? button;
                setChecksOf(pr.url);
            }}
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
                        {m.desktop_git_archived_requests({ type: words.short })}
                        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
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
            {checked && (
                <PullRequestCiPopover
                    key={checked.url}
                    projectId={projectId}
                    url={checked.url}
                    title={checked.title || pullRequestNumber(checked.number, providerOf(checked))}
                    triggerRef={checksRow}
                    onClose={() => setChecksOf(undefined)}
                />
            )}
        </div>
    );
}

import * as m from '@clowdy/i18n/messages';
