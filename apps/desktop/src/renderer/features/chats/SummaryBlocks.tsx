import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Menu, MenuItem } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import { Meter } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Copy, Merge } from '@clowdy/icons/14';

import { useAgentModels, useAgents } from '../../stores';
import { accessHint, accessHintTitle, PULL_REQUEST_STATE_LABEL } from '../changes/gitSummary';
import { hasChecks, PullRequestChecks, PullRequestMark, pullRequestLabel } from '../changes/PullRequestChip';
import { openEffects } from '../openWith';
import { Ring } from './ContextRing';
import { compactState } from './compactState';
import { contextFill } from './contextUsage';
import { modelRow } from './modelSelection';
import styles from './SummaryBlocks.module.css';
import { useOpenChangesTab } from './SummaryChanges';
import { SummaryGroup, SummaryNote, SummaryRow } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useCompact } from './useCompact';
import { type SummaryGit, type SummaryPullRequest, summaryGitState } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/**
 * How full the model's window is: the percent and the size in a row, the same numbers the ring in the message box shows (`contextFill`), a small bar under them and the chat's model at
 * the end of the heading. A press compacts the context as the ring does, with the ring's availability (`compactState`): while the agent cannot, the row is off and says why in a line under it,
 * and while a compact waits in the chat's queue it says so. A chat whose orchestrator has not reported its window says so.
 */
export function SummaryContext({ chat, run }: { chat: Chat; run: Run | undefined }) {
    const { agents } = useAgents();
    const engine = chat.engine ?? run?.engine;
    const modelId = chat.model ?? run?.model;
    const list = useAgentModels(engine);
    const models = list?.models?.state === 'ok' ? list.models.models : [];
    const model = modelId ? (modelRow(models, modelId)?.name ?? modelId) : undefined;
    const fill = run?.context ? contextFill(run.context) : undefined;
    const compacts = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);

    return (
        <SummaryGroup title="Context" summary={model}>
            {fill ? (
                <SummaryRow
                    icon={<Ring fill={fill} />}
                    detail={`${fill.used} / ${fill.size}`}
                    pressLabel={`${compacts.queued ? 'Compact context queued' : 'Compact context'}, ${fill.label}`}
                    tooltip={compacts.hint}
                    isDisabled={!compacts.available || compacts.queued || isPending}
                    onPress={() => void compact()}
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
            ) : (
                <SummaryNote>No reading yet</SummaryNote>
            )}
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
                onAction={() => {
                    done();
                    copyWithFeedback(pr.url, () => toast.success({ message: 'Link copied' }));
                }}
            >
                <MenuItem id="copyLink" icon={<Copy aria-hidden="true" />} textValue="Copy link">
                    Copy link
                </MenuItem>
            </Menu>
        </PopoverScroll>
    );
}

/** One pull request, the Changes tab's data in a row of the summary: the state mark, the title, its number and its checks. A press opens it on GitHub; the menu has the copy of its link. */
function PullRequestRow({ pr }: { pr: SummaryPullRequest }) {
    const closeSummary = useCloseSummary();
    const state = PULL_REQUEST_STATE_LABEL[pr.state];

    return (
        <SummaryRow
            icon={<PullRequestMark pr={pr} />}
            detail={
                <span className={styles.counts}>
                    {`PR #${pr.number}`}
                    {hasChecks(pr) && <PullRequestChecks pr={pr} />}
                </span>
            }
            pressLabel={pullRequestLabel(pr)}
            onPress={() => {
                openEffects.openUrl(pr.url);
                closeSummary();
            }}
            menu={{
                label: `More for pull request ${pr.number}, ${state}`,
                render: ({ done }) => <PullRequestMenu pr={pr} done={done} />,
            }}
        >
            <span title={pr.title} className={pr.stale ? styles.stale : undefined}>
                {pr.title || `PR #${pr.number}`}
            </span>
        </SummaryRow>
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

/**
 * The pull requests of the chat's branch, the Changes tab's rows (the open and draft ones, else the newest merged one). A press opens one on GitHub and shuts the popover; its menu copies
 * its link. The group is not there while the branch has no pull request and no commits of its own (the default branch gets no `No pull request` line). A branch with commits and no
 * pull request says so in a row whose press opens the Changes tab, where the pull request is created; it says what Changes says when `gh` is missing or signed out, when nothing could be read,
 * and while the branch's history is read.
 */
export function SummaryPullRequests({ git }: { git: SummaryGit }) {
    const openChanges = useOpenChangesTab();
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
            <SummaryNote icon={<Merge />} title={accessHintTitle(facts.access, facts.repo)}>
                {hint}
            </SummaryNote>
        ) : !pullRequest.settled || git.pullRequestsReading ? (
            <SummaryNote icon={<Merge />}>{words.reading}</SummaryNote>
        ) : pullRequest.error !== undefined && pullRequest.value === undefined ? (
            <SummaryNote icon={<Merge />}>{words.unreadable}</SummaryNote>
        ) : (
            <SummaryRow
                icon={<Merge />}
                pressLabel="No pull request, open Changes to create one"
                onPress={() => openChanges()}
            >
                No pull request
            </SummaryRow>
        );
    }

    return (
        <SummaryGroup title="Pull requests" label="Pull requests of the branch">
            {content}
        </SummaryGroup>
    );
}
