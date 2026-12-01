import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { MergeCanceled, Merge as SmallMerge } from '@clowdy/icons/12';
import { CircleCheck, CircleWarning, Merge } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import { openEffects } from '../openWith';
import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestChip.module.css';

import type { GitChecks, GitPullRequestSummary } from '@clowdy/protocol';

type ChipPullRequest = GitPullRequestSummary & { checks?: GitChecks };

/** The merge mark of a pull request, in the colour of its state. */
export function PullRequestMark({ pr }: { pr: GitPullRequestSummary }) {
    return <Merge className={styles.prMark} data-state={pr.state} aria-hidden="true" />;
}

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

/** What a screen reader hears of a pull request's row: its state, its title and its checks. */
export function pullRequestLabel(pr: ChipPullRequest): string {
    const { failing, passing } = pr.checks ?? { failing: 0, passing: 0 };
    const counts = [failing > 0 && `${failing} failed`, passing > 0 && `${passing} passed`].filter(Boolean).join(', ');

    return `Open pull request ${pr.number} on GitHub: ${PULL_REQUEST_STATE_LABEL[pr.state]}, ${pr.title}${counts ? `, ${counts}` : ''}`;
}

export function PullRequestChip({ pr, stale, onOpen }: { pr: ChipPullRequest; stale: boolean; onOpen?: () => void }) {
    const finished = pr.state === 'merged' || pr.state === 'closed';
    const FinishedIcon = pr.state === 'merged' ? SmallMerge : MergeCanceled;

    return (
        <GridListItem
            id={pr.url}
            textValue={`${pr.title} PR #${pr.number}`}
            className={styles.row}
            data-stale={stale || undefined}
            aria-label={pullRequestLabel(pr)}
            icon={<Github size={14} aria-hidden="true" />}
            onAction={() => {
                openEffects.openUrl(pr.url);
                onOpen?.();
            }}
            endAffix={
                !finished || hasChecks(pr) ? (
                    <span className={styles.indicators}>
                        {!finished && <PullRequestMark pr={pr} />}
                        {hasChecks(pr) && <PullRequestChecks pr={pr} />}
                    </span>
                ) : undefined
            }
        >
            <Text slot="label" className={styles.copy}>
                <Text variant="sm" weight="medium" truncate title={pr.title}>
                    {pr.title || `PR #${pr.number}`}
                </Text>
                <Text variant="xs" color="secondary" className={styles.metadata}>
                    {`PR #${pr.number}`}
                    {finished && (
                        <span className={styles.status} data-state={pr.state}>
                            <FinishedIcon className={styles.prMark} data-state={pr.state} aria-hidden="true" />
                            {PULL_REQUEST_STATE_LABEL[pr.state]}
                        </span>
                    )}
                </Text>
            </Text>
        </GridListItem>
    );
}
