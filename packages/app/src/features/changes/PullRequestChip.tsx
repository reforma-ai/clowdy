import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridList, GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { Close } from '@clowdy/icons/12';
import { CircleWarning } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectUi } from '../../stores';
import { appendTextIntoComposer, useHasComposer } from '../chats/composerBridge';
import { CiBars, CiRunDetails, ciRunSummary, hasWorkflowSegments, progressParts } from '../ciRuns/CiRunDetails';
import { checkBars, checksSummary, fixRequest, hasChecks } from '../ciRuns/ciRun';
import { cardViewOf, rememberCardView } from '../ciRuns/ciRunMemory';
import { pullRequestCiOf } from '../ciRuns/pullRequestCi';
import { rerunCi } from '../ciRuns/rerunCi';
import { usePullRequestCi } from '../ciRuns/usePullRequestCi';
import { openEffects } from '../openWith';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestChip.module.css';
import { PullRequestCommitCount, PullRequestStatus } from './PullRequestStatus';
import { ciSummaryColor, InlineChatRunDetails } from './SourceControlCiCard';

import type { ChatCiRun, ChatId, GitChecks, GitPullRequestSummary, ProjectId } from '@clowdy/protocol';

type ChipPullRequest = GitPullRequestSummary & { checks?: GitChecks; ciRun?: ChatCiRun };

/** What a screen reader hears of a pull request's row: its state, its title and its checks. A merge request of GitLab (`provider`) says so. */
export function pullRequestLabel(pr: ChipPullRequest, provider?: 'gitlab'): string {
    const { failing, passing, pending } = pr.checks ?? { failing: 0, passing: 0, pending: 0 };
    const commits =
        pr.commitCount !== undefined && pr.commitCount > 0
            ? m.desktop_settings_git_commit_count({ count: pr.commitCount })
            : undefined;
    const counts = [
        commits,
        failing > 0 && `${failing} failed`,
        passing > 0 && `${passing} passed`,
        pending > 0 && `${pending} running`,
    ]
        .filter(Boolean)
        .join(', ');
    const words = forgeWords(provider);

    return `Open ${words.request} ${pr.number} on ${words.site}: ${PULL_REQUEST_STATE_LABEL[pr.state]}, ${pr.title}${counts ? `, ${counts}` : ''}`;
}

export function PullRequestChip({
    projectId,
    chatId,
    pr,
    stale,
    statusUnknown,
    provider,
    sourceLabel,
    triagePausedReason,
    onOpen,
    onUnlink,
    endAction,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    pr: ChipPullRequest;
    stale: boolean;
    statusUnknown?: boolean;
    /** `gitlab` for a merge request. */
    provider?: 'gitlab';
    sourceLabel?: string;
    triagePausedReason?: string;
    onOpen?: () => void;
    onUnlink?: () => void;
    endAction?: ReactNode;
}) {
    const [checksOpen, setChecksOpen] = useState(false);
    const words = forgeWords(provider);
    const number = pullRequestNumber(pr.number, provider);
    const statusNote = statusUnknown
        ? m.desktop_git_request_status_unknown()
        : stale
          ? m.desktop_git_request_last_known_status()
          : undefined;
    const label = statusUnknown ? m.desktop_git_request_open({ request: number }) : pullRequestLabel(pr, provider);
    const hasPrChecks = hasChecks(pr.checks);
    const showChecks = hasPrChecks || pr.ciRun !== undefined;

    // A push that clears checks collapses the inline drawer; it stays closed if checks appear again later.
    useEffect(() => {
        if (!showChecks && checksOpen) setChecksOpen(false);
    }, [showChecks, checksOpen]);

    return (
        <div role="listitem" className={styles.card} data-pull-request-card={pr.url} data-stale={stale || undefined}>
            <GridList
                size="sm"
                className={styles.headList}
                aria-label={pr.title || number}
                keyboardNavigationBehavior={endAction || onUnlink ? 'tab' : 'arrow'}
            >
                <GridListItem
                    id={pr.url}
                    textValue={`${pr.title} ${number}${sourceLabel ? ` ${sourceLabel}` : ''}`}
                    className={styles.row}
                    data-stale={stale || undefined}
                    align="start"
                    aria-label={statusNote ? `${label}, ${statusNote}` : label}
                    icon={
                        provider === 'gitlab' ? (
                            <Gitlab size={14} className={styles.logo} aria-hidden="true" />
                        ) : (
                            <Github size={14} className={styles.logo} aria-hidden="true" />
                        )
                    }
                    onAction={() => {
                        openEffects.openUrl(pr.url);
                        onOpen?.();
                    }}
                    endAffix={
                        endAction ??
                        (onUnlink ? (
                            <RowControls className={styles.controls}>
                                <RowActionButton
                                    icon={<Close size={12} aria-hidden="true" />}
                                    label={m.desktop_git_unlink_pr({ short: words.short })}
                                    onPress={onUnlink}
                                />
                            </RowControls>
                        ) : undefined)
                    }
                >
                    <Text slot="label" className={styles.copy}>
                        <Text variant="sm" weight="medium" truncate title={pr.title}>
                            {pr.title || number}
                        </Text>
                        <Text variant="xs" color="secondary" className={styles.metadata}>
                            <span className={styles.number}>{number}</span>
                            {!statusUnknown && <PullRequestCommitCount count={pr.commitCount} />}
                            {sourceLabel && (
                                <span className={styles.source} title={sourceLabel}>
                                    {sourceLabel}
                                </span>
                            )}
                            {triagePausedReason && (pr.state === 'open' || pr.state === 'draft') && (
                                <span className={styles.triagePaused} title={triagePausedReason}>
                                    <CircleWarning size={10} className={styles.triagePausedIcon} aria-hidden="true" />
                                    <span className={styles.triagePausedText}>{triagePausedReason}</span>
                                </span>
                            )}
                            <span className={styles.status}>
                                <PullRequestStatus state={statusUnknown ? undefined : pr.state} note={statusNote} />
                            </span>
                        </Text>
                    </Text>
                </GridListItem>
            </GridList>

            {showChecks && (
                <Collapsible as="Fragment" open={checksOpen} onOpenChange={setChecksOpen}>
                    {({ state }) => (
                        <>
                            <CollapsibleTrigger asChild>
                                <PullRequestChecksFooter pr={pr} number={number} expanded={state.isExpanded} />
                            </CollapsibleTrigger>
                            <CollapsibleMotionContent>
                                {state.isExpanded && (
                                    <div
                                        className={styles.detailsPanel}
                                        role="region"
                                        aria-label={m.desktop_ci_checks_of({ title: pr.title || number })}
                                    >
                                        {pr.ciRun ? (
                                            <InlineChatRunDetails
                                                projectId={projectId}
                                                chatId={chatId}
                                                run={pr.ciRun}
                                                onClose={() => setChecksOpen(false)}
                                            />
                                        ) : (
                                            <InlinePullRequestCi
                                                projectId={projectId}
                                                url={pr.url}
                                                onClose={() => setChecksOpen(false)}
                                            />
                                        )}
                                    </div>
                                )}
                            </CollapsibleMotionContent>
                        </>
                    )}
                </Collapsible>
            )}
        </div>
    );
}

const PullRequestChecksFooter = observer(function PullRequestChecksFooter({
    pr,
    number,
    expanded,
    ...buttonProps
}: {
    pr: ChipPullRequest;
    number: string;
    expanded: boolean;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
    const transport = usePlaceTransport();
    const hasPrChecks = hasChecks(pr.checks);
    const summaryBars = hasPrChecks ? checkBars(pr.checks!) : [];
    const readRun = pullRequestCiOf(transport).runOf(pr.url, !expanded);
    // A Git refresh can bring newer checks even without a CI event. Use the cached grouping while their counts agree.
    const cachedGroupsMatch =
        readRun &&
        hasWorkflowSegments(readRun) &&
        (!hasPrChecks ||
            readRun.jobs
                .map(job => job.state)
                .sort()
                .join() ===
                summaryBars
                    .map(bar => bar.state)
                    .sort()
                    .join());
    const activeRun = pr.ciRun ?? (expanded || cachedGroupsMatch ? readRun : undefined);
    const parts = activeRun ? progressParts(activeRun) : [];
    const bars = activeRun
        ? parts.length > 0
            ? parts
            : !activeRun.afterMerge && hasPrChecks
              ? summaryBars
              : [{ id: activeRun.state, state: activeRun.state }]
        : summaryBars;
    const summaryText = activeRun ? ciRunSummary(activeRun) : hasPrChecks ? checksSummary(pr.checks!) : '';
    const summaryColor = ciSummaryColor(activeRun, pr.checks);
    const footerLabel = summaryText
        ? `${m.desktop_ci_show_checks({ request: number })}, ${summaryText}`
        : m.desktop_ci_show_checks({ request: number });

    return (
        <button
            {...buttonProps}
            type="button"
            className={styles.checksFooter}
            aria-label={footerLabel}
            aria-expanded={expanded}
        >
            <CiBars parts={bars} className={styles.bars} />
            {summaryText && (
                <Text variant="xs" color={summaryColor} className={styles.checksSummary}>
                    {summaryText}
                </Text>
            )}
            <ChevronDown
                size={10}
                className={styles.chevron}
                data-expanded={expanded || undefined}
                aria-hidden="true"
            />
        </button>
    );
});

const InlinePullRequestCi = observer(function InlinePullRequestCi({
    projectId,
    url,
    onClose,
}: {
    projectId: ProjectId;
    url: string;
    onClose: () => void;
}) {
    const transport = usePlaceTransport();
    const ui = useProjectUi();
    const hasComposer = useHasComposer();
    const { run, failed, refresh } = usePullRequestCi(projectId, url);
    const [openJobs, setOpenJobs] = useState(() => cardViewOf(url).jobs);

    const fix = async () => {
        if (!run || !appendTextIntoComposer(fixRequest(run))) return;
        ui.showChat();
        onClose();
    };
    const rerun = () =>
        rerunCi(async () => {
            await transport.rerunPullRequestCi(projectId, url);
            await refresh();
        });

    if (!run) {
        return (
            <Text variant="xs" color="secondary" className={styles.note} role="status">
                {failed ? (
                    m.desktop_ci_read_failed()
                ) : (
                    <>
                        <Spinner className={styles.spinner} role="presentation" aria-label={undefined} />
                        {m.desktop_ci_reading()}
                    </>
                )}
            </Text>
        );
    }

    return (
        <CiRunDetails
            run={run}
            showBars={false}
            openJobs={openJobs}
            onOpenJobsChange={jobs => {
                rememberCardView(url, { ...cardViewOf(url), jobs });
                setOpenJobs(jobs);
            }}
            onFix={run.state === 'failed' && hasComposer ? fix : undefined}
            onRerun={run.canRerun ? rerun : undefined}
        />
    );
});
