import { GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { CircleCheck, CircleWarning, MergeCancel, MergeInto } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import { openEffects } from '../openWith';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestChip.module.css';

import type { GitChecks, GitPullRequestSummary } from '@clowdy/protocol';

type ChipPullRequest = GitPullRequestSummary & { checks?: GitChecks };

/** Whether a pull request has checks to count. */
export const hasChecks = ({ checks }: ChipPullRequest): boolean =>
    (checks?.failing ?? 0) > 0 || (checks?.passing ?? 0) > 0;

/** The failed and passed checks of a pull request, as the rows of the Changes tab draw them. */
export function PullRequestChecks({ pr }: { pr: ChipPullRequest }) {
    const { failing, passing } = pr.checks ?? { failing: 0, passing: 0 };

    return (
        <span className={styles.checkCounts} aria-hidden="true">
            {failing > 0 && (
                <span className={styles.checkCount} data-check="failed">
                    <CircleWarning className={styles.failed} />
                    {failing}
                </span>
            )}
            {passing > 0 && (
                <span className={styles.checkCount} data-check="passed">
                    <CircleCheck className={styles.passed} />
                    {passing}
                </span>
            )}
        </span>
    );
}

/** What a screen reader hears of a pull request's row: its state, its title and its checks. A merge request of GitLab (`provider`) says so. */
export function pullRequestLabel(pr: ChipPullRequest, provider?: 'gitlab'): string {
    const { failing, passing } = pr.checks ?? { failing: 0, passing: 0 };
    const counts = [failing > 0 && `${failing} failed`, passing > 0 && `${passing} passed`].filter(Boolean).join(', ');
    const words = forgeWords(provider);

    return `Open ${words.request} ${pr.number} on ${words.site}: ${PULL_REQUEST_STATE_LABEL[pr.state]}, ${pr.title}${counts ? `, ${counts}` : ''}`;
}

export function PullRequestChip({
    pr,
    stale,
    statusUnknown,
    provider,
    sourceLabel,
    triagePausedReason,
    onOpen,
    onUnlink,
}: {
    pr: ChipPullRequest;
    stale: boolean;
    statusUnknown?: boolean;
    /** `gitlab` for a merge request. */
    provider?: 'gitlab';
    sourceLabel?: string;
    triagePausedReason?: string;
    onOpen?: () => void;
    onUnlink?: () => void;
}) {
    const StatusIcon = pr.state === 'closed' ? MergeCancel : MergeInto;
    const words = forgeWords(provider);
    const number = pullRequestNumber(pr.number, provider);
    const hasEndAffix = hasChecks(pr) || onUnlink !== undefined;
    const statusNote = statusUnknown
        ? m.desktop_git_request_status_unknown()
        : stale
          ? m.desktop_git_request_last_known_status()
          : undefined;
    const label = statusUnknown ? m.desktop_git_request_open({ request: number }) : pullRequestLabel(pr, provider);

    return (
        <GridListItem
            id={pr.url}
            textValue={`${pr.title} ${number}${sourceLabel ? ` ${sourceLabel}` : ''}`}
            className={styles.row}
            data-stale={stale || undefined}
            aria-label={statusNote ? `${label}, ${statusNote}` : label}
            icon={
                provider === 'gitlab' ? (
                    <Gitlab size={14} aria-hidden="true" />
                ) : (
                    <Github size={14} aria-hidden="true" />
                )
            }
            onAction={() => {
                openEffects.openUrl(pr.url);
                onOpen?.();
            }}
            endAffix={
                hasEndAffix ? (
                    <span className={styles.end}>
                        {hasChecks(pr) && (
                            <span className={styles.indicators}>
                                <PullRequestChecks pr={pr} />
                            </span>
                        )}
                        {onUnlink && (
                            <RowControls className={styles.controls}>
                                <RowActionButton
                                    icon={<Close size={12} aria-hidden="true" />}
                                    label={m.desktop_git_unlink_pr({ short: words.short })}
                                    onPress={onUnlink}
                                />
                            </RowControls>
                        )}
                    </span>
                ) : undefined
            }
        >
            <Text slot="label" className={styles.copy}>
                <Text variant="sm" weight="medium" truncate title={pr.title}>
                    {pr.title || number}
                </Text>
                <Text variant="xs" color="secondary" className={styles.metadata}>
                    {number}
                    <span
                        className={styles.status}
                        data-state={statusUnknown ? undefined : pr.state}
                        title={statusNote}
                    >
                        {!statusUnknown && <StatusIcon size={10} data-state={pr.state} aria-hidden="true" />}
                        {statusUnknown ? statusNote : PULL_REQUEST_STATE_LABEL[pr.state]}
                    </span>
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
                </Text>
            </Text>
        </GridListItem>
    );
}
