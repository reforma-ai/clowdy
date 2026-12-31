import * as m from '@clowdy/i18n/messages';
import { Commit, MergeCancel, MergeInto } from '@clowdy/icons/14';

import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestStatus.module.css';

import type { GitPullRequestState } from '@clowdy/protocol';

/** Number of commits in a pull request, shown between its number and state. */
export function PullRequestCommitCount({ count }: { count?: number }) {
    if (count === undefined || count <= 0) return null;
    const label = m.desktop_settings_git_commit_count({ count });

    return (
        <span className={styles.commits} role="img" data-pr-commits={count} title={label} aria-label={label}>
            <Commit size={12} aria-hidden="true" />
            {count}
        </span>
    );
}

/** The state of a pull request in its colour, after its number. Without a state the note stands in its place, else it is a hint. */
export function PullRequestStatus({ state, note }: { state?: GitPullRequestState; note?: string }) {
    const Icon = state === 'closed' ? MergeCancel : MergeInto;

    return (
        <span className={styles.status} data-state={state} title={note}>
            {state && <Icon size={10} data-state={state} aria-hidden="true" />}
            {state ? PULL_REQUEST_STATE_LABEL[state] : note}
        </span>
    );
}
