import { Button } from '@clowdy/components/Button';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowRight, ArrowUpRight } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { isCiFinished } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useId } from 'react';

import { CiRunDetails, CiRunSummary } from '../ciRuns/CiRunDetails';
import { usePullRequestCi } from '../ciRuns/usePullRequestCi';
import { pullRequestNumber } from './forgeWords';
import styles from './PullRequestPreview.module.css';
import { PullRequestCommitCount, PullRequestStatus } from './PullRequestStatus';

import type { GitPullRequestSummary, ProjectId } from '@clowdy/protocol';

/**
 * A pull request and its CI to read, for a card that shows on hover: what the row in Changes says, and under it the jobs. The CI is read only while this is mounted, and is the
 * reading that the row and the popover show.
 */
export const PullRequestPreview = observer(function PullRequestPreview({
    projectId,
    pr,
    provider,
    stale,
    warning,
    note,
    onOpen,
}: {
    projectId: ProjectId;
    pr: GitPullRequestSummary;
    /** `gitlab` for a merge request. */
    provider?: 'gitlab';
    stale?: boolean;
    /** Something local that is not reflected in the pull request yet, such as unpushed commits. */
    warning?: string;
    /** What else there is to know of the place it is shown at. */
    note?: string;
    /** When provided, turns the PR header into a pressable link that opens the pull request. */
    onOpen?: () => void;
}) {
    const { run, failed } = usePullRequestCi(projectId, pr.url);
    const number = pullRequestNumber(pr.number, provider);
    const Site = provider === 'gitlab' ? Gitlab : Github;
    const hasJobs = Boolean(run?.jobs.length);
    const hasNoChecks = run !== undefined && !hasJobs && !isCiFinished(run.state);
    const detailsId = useId();
    const openLabel = pr.title
        ? `${m.desktop_git_request_open({ request: number })}: ${pr.title}`
        : m.desktop_git_request_open({ request: number });
    const headerContent = (
        <>
            <Site size={14} className={styles.site} aria-hidden="true" />
            <div className={styles.copy}>
                <div className={styles.titleRow}>
                    <Text variant="sm" weight="medium" className={styles.title}>
                        {pr.title || number}
                    </Text>
                    {onOpen && <ArrowUpRight size={14} className={styles.openIcon} aria-hidden="true" />}
                </div>
                <div id={onOpen ? detailsId : undefined} className={styles.details}>
                    <Text variant="xs" color="secondary" className={styles.metadata}>
                        <span className={styles.number}>{number}</span>
                        <PullRequestCommitCount count={pr.commitCount} />
                        <PullRequestStatus state={pr.state} />
                        {run && !hasNoChecks && <CiRunSummary run={run} className={styles.summary} />}
                    </Text>
                    {pr.head && pr.base && (
                        <Text variant="xs" color="secondary" className={styles.branches} data-pr-branches>
                            <span className={styles.branchHead}>{pr.head}</span>
                            <ArrowRight size={10} className={styles.branchArrow} aria-hidden="true" />
                            <span className={styles.srOnly}> → </span>
                            <span className={styles.branchBase}>{pr.base}</span>
                        </Text>
                    )}
                    {warning && (
                        <Text variant="xs" color="warning">
                            {warning}
                        </Text>
                    )}
                    {(stale || (run && failed)) && (
                        <Text variant="xs" color="secondary">
                            {m.desktop_git_request_last_known_status()}
                        </Text>
                    )}
                    {note && (
                        <Text variant="xs" color="secondary">
                            {note}
                        </Text>
                    )}
                </div>
            </div>
        </>
    );

    return (
        <>
            <div className={styles.header} data-line={!hasJobs || undefined}>
                {onOpen ? (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="unset"
                        className={styles.headerButton}
                        contentClassName={styles.headerButtonContent}
                        aria-label={openLabel}
                        aria-describedby={detailsId}
                        onPress={onOpen}
                    >
                        {headerContent}
                    </Button>
                ) : (
                    headerContent
                )}
            </div>
            {run && hasJobs ? (
                <div className={styles.ciDetails}>
                    <CiRunDetails run={run} />
                </div>
            ) : (
                <Text variant="xs" color="secondary" className={styles.note}>
                    {run ? (
                        hasNoChecks ? (
                            m.desktop_ci_no_checks()
                        ) : (
                            m.desktop_ci_no_jobs()
                        )
                    ) : failed ? (
                        m.desktop_ci_read_failed()
                    ) : (
                        <>
                            <Spinner className={styles.spinner} role="presentation" aria-label={undefined} />
                            {m.desktop_ci_reading()}
                        </>
                    )}
                </Text>
            )}
        </>
    );
});
