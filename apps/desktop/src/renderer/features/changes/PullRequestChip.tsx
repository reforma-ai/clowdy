import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { CircleCheck, CircleWarning, MergeCancel, MergeInto } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import { openEffects } from '../openWith';
import { forgeWords } from './forgeWords';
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

/** The short name of a pull request: `PR #12`, or `MR !12` on GitLab. */
export const pullRequestNumber = (number: number, provider?: 'gitlab'): string => {
    const words = forgeWords(provider);

    return `${words.short} ${words.reference(number)}`;
};

export function PullRequestChip({
    pr,
    stale,
    provider,
    onOpen,
}: {
    pr: ChipPullRequest;
    stale: boolean;
    /** `gitlab` for a merge request. */
    provider?: 'gitlab';
    onOpen?: () => void;
}) {
    const StatusIcon = pr.state === 'closed' ? MergeCancel : MergeInto;
    const number = pullRequestNumber(pr.number, provider);

    return (
        <GridListItem
            id={pr.url}
            textValue={`${pr.title} ${number}`}
            className={styles.row}
            data-stale={stale || undefined}
            aria-label={pullRequestLabel(pr, provider)}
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
                hasChecks(pr) ? (
                    <span className={styles.indicators}>
                        <PullRequestChecks pr={pr} />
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
                    <span className={styles.status} data-state={pr.state}>
                        <StatusIcon size={10} data-state={pr.state} aria-hidden="true" />
                        {PULL_REQUEST_STATE_LABEL[pr.state]}
                    </span>
                </Text>
            </Text>
        </GridListItem>
    );
}
