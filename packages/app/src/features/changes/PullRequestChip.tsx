import { Button } from '@clowdy/components/Button';
import { GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { CircleCheck, CircleMinus, CircleWarning, MergeCancel, MergeInto } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import { areChecksRunning, hasChecks } from '../ciRuns/ciRun';
import { openEffects } from '../openWith';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestChip.module.css';

import type { GitChecks, GitPullRequestSummary } from '@clowdy/protocol';

type ChipPullRequest = GitPullRequestSummary & { checks?: GitChecks };

/** The checks of a pull request in short: what failed, and how far the rest got or how many passed. */
function PullRequestChecks({ checks }: { checks: GitChecks }) {
    const { state, failing, passing, pending, skipped } = checks;
    const finished = failing + passing + skipped;
    const failed = failing > 0 || state === 'failing';
    const running = areChecksRunning(checks);

    return (
        <span className={styles.checkCounts} aria-hidden="true">
            {failed && (
                <span className={styles.checkCount} data-check="failed">
                    <CircleWarning className={styles.failed} />
                    {failing > 0 && failing}
                </span>
            )}
            {running ? (
                <span className={styles.checkCount} data-check="running">
                    <Spinner className={styles.running} />
                    {finished + pending > 0 && `${finished}/${finished + pending}`}
                </span>
            ) : passing > 0 ? (
                <span className={styles.checkCount} data-check="passed">
                    <CircleCheck className={styles.passed} />
                    {passing}
                </span>
            ) : (
                !failed && (
                    <span className={styles.checkCount} data-check="skipped">
                        <CircleMinus />
                    </span>
                )
            )}
        </span>
    );
}

/** What a screen reader hears of a pull request's row: its state, its title and its checks. A merge request of GitLab (`provider`) says so. */
export function pullRequestLabel(pr: ChipPullRequest, provider?: 'gitlab'): string {
    const { failing, passing, pending } = pr.checks ?? { failing: 0, passing: 0, pending: 0 };
    const counts = [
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
    const StatusIcon = pr.state === 'closed' ? MergeCancel : MergeInto;
    const words = forgeWords(provider);
    const number = pullRequestNumber(pr.number, provider);
    const hasEndAffix = hasChecks(pr.checks) || onUnlink !== undefined;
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
                        {hasChecks(pr.checks) && (
                            <RowControls>
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    className={styles.checks}
                                    preventFocusOnPress
                                    aria-label={m.desktop_ci_show_checks({ request: number })}
                                    aria-haspopup="dialog"
                                    aria-expanded={checksOpen === true}
                                    onPress={event => onShowChecks(event.target)}
                                >
                                    <PullRequestChecks checks={pr.checks} />
                                </Button>
                            </RowControls>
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
