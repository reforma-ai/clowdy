import { Button } from '@clowdy/components/Button';
import { GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { CircleWarning } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import { JobBars } from '../ciRuns/CiRunDetails';
import { checkBars, checksSummary, hasChecks } from '../ciRuns/ciRun';
import { openEffects } from '../openWith';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestChip.module.css';
import { PullRequestCommitCount, PullRequestStatus } from './PullRequestStatus';

import type { GitChecks, GitPullRequestSummary } from '@clowdy/protocol';

type ChipPullRequest = GitPullRequestSummary & { checks?: GitChecks };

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
    pr,
    stale,
    statusUnknown,
    provider,
    sourceLabel,
    triagePausedReason,
    checksOpen,
    onOpen,
    onShowChecks,
    onUnlink,
}: {
    pr: ChipPullRequest;
    stale: boolean;
    statusUnknown?: boolean;
    /** `gitlab` for a merge request. */
    provider?: 'gitlab';
    sourceLabel?: string;
    triagePausedReason?: string;
    /** Its checks are on show. */
    checksOpen?: boolean;
    onOpen?: () => void;
    /** Shows the checks by the button that was pressed. */
    onShowChecks: (button: Element) => void;
    onUnlink?: () => void;
}) {
    const words = forgeWords(provider);
    const number = pullRequestNumber(pr.number, provider);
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
                onUnlink ? (
                    <RowControls className={styles.controls}>
                        <RowActionButton
                            icon={<Close size={12} aria-hidden="true" />}
                            label={m.desktop_git_unlink_pr({ short: words.short })}
                            onPress={onUnlink}
                        />
                    </RowControls>
                ) : undefined
            }
        >
            <Text slot="label" className={styles.copy} data-beside-control={onUnlink ? true : undefined}>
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
                {hasChecks(pr.checks) && (
                    <RowControls className={styles.checks}>
                        <Button
                            size="unset"
                            variant="filling"
                            color="secondary"
                            className={styles.checksButton}
                            contentClassName={styles.checksContent}
                            preventFocusOnPress
                            tooltip={checksSummary(pr.checks)}
                            tooltipDisabled={checksOpen}
                            aria-label={m.desktop_ci_show_checks({ request: number })}
                            aria-haspopup="dialog"
                            aria-expanded={checksOpen === true}
                            onPress={event => onShowChecks(event.target)}
                        >
                            <JobBars jobs={checkBars(pr.checks)} className={styles.bars} />
                        </Button>
                    </RowControls>
                )}
            </Text>
        </GridListItem>
    );
}
