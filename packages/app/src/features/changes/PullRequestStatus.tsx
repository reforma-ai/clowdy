import { MergeCancel, MergeInto } from '@clowdy/icons/14';

import { PULL_REQUEST_STATE_LABEL } from './gitSummary';
import styles from './PullRequestStatus.module.css';

import type { GitPullRequestState } from '@clowdy/protocol';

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
