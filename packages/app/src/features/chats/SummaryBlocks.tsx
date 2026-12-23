import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Meter, ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Collapse, MergeInto } from '@clowdy/icons/14';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { GitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useAgents, useRootStore } from '../../stores';
import { BranchPullRequestList } from '../changes/BranchPullRequestList';
import { CreatePullRequest, canGeneratePullRequest } from '../changes/CreatePullRequest';
import { forgeWords } from '../changes/forgeWords';
import { placeRef } from '../changes/gitFacts';
import { accessHint, accessHintTitle } from '../changes/gitSummary';
import { compactState } from './compactState';
import { cacheReadout, contextFill } from './contextUsage';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryRow } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useCompact } from './useCompact';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** Usage and its compact action, with a loading state while a reading is being replaced. */
export function SummaryContext({
    chat,
    run,
    awaitingReading = false,
}: {
    chat: Chat;
    run: Run | undefined;
    awaitingReading?: boolean;
}) {
    const { agents } = useAgents();
    const fill = run?.context && run.context.size > 0 ? contextFill(run.context) : undefined;
    const cache = cacheReadout(run?.usage);
    const compacts = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);

    if (!fill && !awaitingReading) return null;

    const tokens = fill && `${fill.used} / ${fill.size}`;

    return (
        <SummaryGroup
            title={m.desktop_conversation_context_usage()}
            summary={
                compacts.available ? (
                    <Button
                        size="xs"
                        variant="filling"
                        color="secondary"
                        iconOnly
                        className={styles.compact}
                        aria-label={m.desktop_conversation_compact_context()}
                        tooltip={compacts.hint}
                        isDisabled={!fill || compacts.queued}
                        isPending={isPending}
                        onPress={() => void compact()}
                    >
                        <Collapse />
                    </Button>
                ) : undefined
            }
        >
            <SummaryRow
                detail={
                    tokens && cache ? (
                        <Tooltip
                            content={`${m.desktop_conversation_cache_hit_rate()}: ${cache.label}`}
                            nonInteractiveTrigger
                        >
                            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The count has a keyboard-accessible tooltip. */}
                            <span tabIndex={0}>{tokens}</span>
                        </Tooltip>
                    ) : (
                        tokens
                    )
                }
                footer={
                    <div className={styles.context}>
                        {fill ? (
                            <Meter
                                className={styles.meter}
                                aria-label={m.desktop_conversation_context_used()}
                                value={fill.percent}
                                valueLabel={fill.label}
                                tone={fill.tone === 'normal' ? 'primary' : fill.tone}
                            />
                        ) : (
                            <ProgressBar className={styles.meter} aria-label={m.desktop_updating()} isIndeterminate />
                        )}
                        {compacts.queued && compacts.hint && (
                            <Text variant="xs" className={styles.note}>
                                {compacts.hint}
                            </Text>
                        )}
                    </div>
                }
            >
                {fill?.label ?? m.desktop_updating()}
            </SummaryRow>
        </SummaryGroup>
    );
}

/**
 * Whether the branch has commits of its own: work that is not in the branch it is meant for (`GitBase.ahead`), and it is not that branch itself (the default branch of a folder's own
 * checkout, which has no base but its own remote copy). These are the rail's facts, the ones its `ahead` stage and its dot read. A branch with no commits of its own has no pull request to
 * make, so its group says nothing of one.
 */
export function hasOwnCommits(git: SummaryGit): boolean {
    const state = summaryGitState(git);

    if (state.kind !== 'repository' || git.branch === undefined) return false;

    const { base } = state.status;

    return base.state === 'ready' && base.ahead > 0 && base.name !== git.branch && base.name !== `origin/${git.branch}`;
}

/** Pull request rows and meaningful lookup states for the branch. */
export function SummaryPullRequests({ git }: { git: SummaryGit }) {
    const { facts, pullRequests } = git;
    const root = useRootStore();
    const transport = usePlaceTransport();
    const closeSummary = useCloseSummary();
    const provider = facts?.provider;
    const forge = forgeWords(provider);
    const canGenerate = facts && canGeneratePullRequest(facts, git.hasBranchPullRequest);
    let note: ReactNode;

    if (pullRequests.length === 0 && facts && hasOwnCommits(git)) {
        const hint = accessHint(facts.access, facts.repo, provider);
        const { pullRequest } = facts;

        note = hint ? (
            <GridListItem
                icon={<MergeInto />}
                aria-label={accessHintTitle(facts.access, facts.repo, provider)}
                onAction={() => {
                    closeSummary();
                    // GitHub CLI is set up in Settings; a repository switched to the GitHub App is granted in context.
                    if (facts.access !== 'grant_required') {
                        root.ui.openSettings('source-control');
                        return;
                    }
                    openConfirmModal({
                        get title() {
                            return m.desktop_conversation_github_repository_access();
                        },
                        message: (
                            <GitHubRepositoryAccess
                                transport={transport}
                                projectId={facts.key.projectId}
                                place={placeRef(facts.key)}
                            />
                        ),
                        confirmLabel: 'Close',
                        showCancel: false,
                        onConfirm: () => {},
                    });
                }}
            >
                {hint}
            </GridListItem>
        ) : !pullRequest.settled || git.pullRequestsReading ? (
            <GridListItem icon={<MergeInto />}>
                {m.desktop_git_requests_reading({ request: forge.request })}
            </GridListItem>
        ) : (pullRequest.error !== undefined && pullRequest.value === undefined) || git.pullRequestsError ? (
            <GridListItem icon={<MergeInto />}>
                {m.desktop_git_requests_read_failed({ request: forge.request })}
            </GridListItem>
        ) : null;
    }

    if (!canGenerate && pullRequests.length === 0 && !note) return null;

    return (
        <SummaryGroup title={provider === 'gitlab' ? `${forge.Request}s` : m.desktop_git_github_create_pull_request()}>
            {(canGenerate || pullRequests.length > 0) && (
                <div className={styles.pullRequests}>
                    {canGenerate && <CreatePullRequest facts={facts} />}
                    <BranchPullRequestList rows={pullRequests} provider={provider} onOpen={closeSummary} />
                </div>
            )}
            {note && (
                <GridList size="sm" aria-label={m.desktop_git_requests_status({ request: forge.Request })}>
                    {note}
                </GridList>
            )}
        </SummaryGroup>
    );
}
