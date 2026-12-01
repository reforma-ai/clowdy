import { Button } from '@clowdy/components/Button';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuItem } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import { Meter } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Collapse, Copy, Merge } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import { useAgents } from '../../stores';
import { accessHint, accessHintTitle, PULL_REQUEST_STATE_LABEL } from '../changes/gitSummary';
import { hasChecks, PullRequestChecks, PullRequestMark, pullRequestLabel } from '../changes/PullRequestChip';
import { openEffects } from '../openWith';
import { ChangesItem, ChangesNote } from './ChangesItem';
import { compactState } from './compactState';
import { contextFill } from './contextUsage';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryRow } from './SummaryRow';
import { useCompact } from './useCompact';
import { type SummaryGit, type SummaryPullRequest, summaryGitState } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** Usage and its compact action, shown when the context window has a usable size. */
export function SummaryContext({ chat, run }: { chat: Chat; run: Run | undefined }) {
    const { agents } = useAgents();
    const fill = run?.context && run.context.size > 0 ? contextFill(run.context) : undefined;
    const compacts = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);

    if (!fill) return null;

    return (
        <SummaryGroup
            title="Context usage"
            summary={
                <Button
                    size="xs"
                    variant="filling"
                    color="secondary"
                    iconOnly
                    className={styles.compact}
                    aria-label="Compact context"
                    tooltip={compacts.hint}
                    isDisabled={!compacts.available || compacts.queued}
                    isPending={isPending}
                    onPress={() => void compact()}
                >
                    <Collapse />
                </Button>
            }
        >
            <SummaryRow
                detail={`${fill.used} / ${fill.size}`}
                footer={
                    <div className={styles.context}>
                        <Meter
                            className={styles.meter}
                            aria-label="Context used"
                            value={fill.percent}
                            valueLabel={fill.label}
                            tone={fill.tone === 'normal' ? 'primary' : fill.tone}
                        />
                        {(compacts.reason ?? (compacts.queued ? compacts.hint : undefined)) && (
                            <Text variant="xs" className={styles.note}>
                                {compacts.reason ?? compacts.hint}
                            </Text>
                        )}
                    </div>
                }
            >
                {fill.label}
            </SummaryRow>
        </SummaryGroup>
    );
}

/** The menu of a pull request: the copy of its link, which the menus of the Changes tab's rows do not have yet. */
function PullRequestMenu({ pr, done }: { pr: SummaryPullRequest; done: () => void }) {
    return (
        <PopoverScroll>
            <Menu
                aria-label={`Actions for pull request ${pr.number}`}
                size="sm"
                onAction={key => {
                    done();
                    if (key === 'open') openEffects.openUrl(pr.url);
                    else copyWithFeedback(pr.url, () => toast.success({ message: 'Link copied' }));
                }}
            >
                <MenuItem id="open" icon={<Github size={14} aria-hidden="true" />} textValue="Open on GitHub">
                    Open on GitHub
                </MenuItem>
                <MenuItem id="copyLink" icon={<Copy aria-hidden="true" />} textValue="Copy link">
                    Copy link
                </MenuItem>
            </Menu>
        </PopoverScroll>
    );
}

/** A pull request's number, title, state and checks, with a menu for its link. */
function PullRequestRow({ pr }: { pr: SummaryPullRequest }) {
    const state = PULL_REQUEST_STATE_LABEL[pr.state];

    return (
        <ChangesItem
            icon={<Github size={14} aria-hidden="true" />}
            preserveLabel
            detail={
                <span className={styles.pullRequestDetail}>
                    {pr.title && (
                        <span className={styles.pullRequestTitle} title={pr.title}>
                            {pr.title}
                        </span>
                    )}
                    <PullRequestMark pr={pr} />
                    {hasChecks(pr) && <PullRequestChecks pr={pr} />}
                </span>
            }
            pressLabel={pullRequestLabel(pr)}
            menu={{
                label: `More for pull request ${pr.number}, ${state}`,
                render: ({ done }) => <PullRequestMenu pr={pr} done={done} />,
            }}
        >
            <span className={pr.stale ? styles.stale : undefined}>{`#${pr.number}`}</span>
        </ChangesItem>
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

/** Pull request rows and meaningful lookup states inside the Changes group. */
export function SummaryPullRequests({ git }: { git: SummaryGit }) {
    const { facts, pullRequests } = git;
    const words = { reading: 'Reading pull requests', unreadable: "Couldn't read pull requests" };
    let content: ReactNode;

    if (pullRequests.length > 0) {
        content = pullRequests.map(pr => <PullRequestRow key={pr.url} pr={pr} />);
    } else if (!hasOwnCommits(git) || !facts) {
        return null;
    } else {
        const hint = accessHint(facts.access, facts.repo);
        const { pullRequest } = facts;

        content = hint ? (
            <ChangesNote icon={<Merge />} title={accessHintTitle(facts.access, facts.repo)}>
                {hint}
            </ChangesNote>
        ) : !pullRequest.settled || git.pullRequestsReading ? (
            <ChangesNote icon={<Merge />}>{words.reading}</ChangesNote>
        ) : (pullRequest.error !== undefined && pullRequest.value === undefined) || git.pullRequestsError ? (
            <ChangesNote icon={<Merge />}>{words.unreadable}</ChangesNote>
        ) : null;
    }

    return content;
}
