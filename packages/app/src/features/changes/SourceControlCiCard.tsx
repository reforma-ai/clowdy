import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { Workflow } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi } from '../../stores';
import { appendTextIntoComposer, useHasComposer } from '../chats/composerBridge';
import { CiRunDetails, CiRunTitle, causeOf, ciRunSummary, JobBars } from '../ciRuns/CiRunDetails';
import { fixRequest, orderedJobs } from '../ciRuns/ciRun';
import { cardViewOf, rememberCardView } from '../ciRuns/ciRunMemory';
import { rerunCi } from '../ciRuns/rerunCi';
import { openEffects } from '../openWith';
import { LinkIcon } from '../tasks/LinkIcon';
import { pullRequestNumber } from './forgeWords';
import styles from './PullRequestChip.module.css';

import type { ChatCiRun, ChatId, CiRun, GitChecks, ProjectId } from '@clowdy/protocol';

export function ciSummaryColor(run: CiRun | undefined, checks: GitChecks | undefined) {
    if (run) {
        if (run.state === 'failed') return 'danger' as const;
        if (run.state === 'passed') return 'success' as const;
        return 'secondary' as const;
    }
    if (checks?.state === 'failing') return 'danger' as const;
    if (checks?.state === 'passing') return 'success' as const;
    return 'secondary' as const;
}

export function InlineChatRunDetails({
    projectId,
    chatId,
    run,
    onClose,
    showCause = true,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    run: ChatCiRun;
    onClose: () => void;
    showCause?: boolean;
}) {
    const transport = usePlaceTransport();
    const project = useProjectState();
    const ui = useProjectUi();
    const hasComposer = useHasComposer();
    const [openJobs, setOpenJobs] = useState(() => cardViewOf(run.id).jobs);
    const archived = chatId ? project.chats.get(chatId)?.archivedAt !== undefined : false;

    const fix = async () => {
        if (!appendTextIntoComposer(fixRequest(run))) return;
        ui.showChat();
        onClose();
    };
    const rerun = () =>
        rerunCi(() =>
            chatId ? transport.rerunChatCi(projectId, chatId, run.id) : transport.rerunPullRequestCi(projectId, run.url)
        );
    const cause = showCause ? causeOf(run) : undefined;

    return (
        <>
            {cause && (
                <Text variant="xs" color="secondary" className={styles.cause}>
                    {cause}
                </Text>
            )}
            <CiRunDetails
                run={run}
                showBars={false}
                openJobs={openJobs}
                onOpenJobsChange={jobs => {
                    rememberCardView(run.id, { ...cardViewOf(run.id), jobs });
                    setOpenJobs(jobs);
                }}
                onFix={!archived && run.state === 'failed' && hasComposer ? fix : undefined}
                onRerun={!archived && run.canRerun ? rerun : undefined}
            />
        </>
    );
}

/** A non-PR CI run (branch push or watched workflow) rendered in Source Control with the same card geometry as a PR card. */
export const SourceControlCiCard = observer(function SourceControlCiCard({
    projectId,
    chatId,
    run,
    onOpen,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    run: ChatCiRun;
    onOpen?: () => void;
}) {
    const [open, setOpen] = useState(() => cardViewOf(run.id).open ?? false);
    const isPullRequest = run.kind === 'checks';
    const parsedPr = isPullRequest ? parsePullRequestUrl(run.url) : undefined;
    const subtitle =
        causeOf(run) ??
        (parsedPr
            ? pullRequestNumber(parsedPr.number, parsedPr.provider === 'gitlab' ? 'gitlab' : undefined)
            : m.desktop_ci_workflow_run());
    const bars = run.jobs.length > 0 ? orderedJobs(run.jobs) : [{ id: run.state, state: run.state }];
    const summaryText = ciRunSummary(run);
    const summaryColor = ciSummaryColor(run, undefined);

    const setExpanded = (nextOpen: boolean) => {
        rememberCardView(run.id, { ...cardViewOf(run.id), open: nextOpen });
        setOpen(nextOpen);
    };

    return (
        <div role="listitem" className={styles.card} data-ci-run-card={run.id}>
            <GridList size="sm" className={styles.headList} aria-label={run.title}>
                <GridListItem
                    id={run.id}
                    textValue={`${run.title} ${subtitle} ${summaryText}`}
                    className={styles.row}
                    align="start"
                    aria-label={`${m.desktop_ci_open({ title: run.title })}, ${subtitle}, ${summaryText}`}
                    icon={
                        isPullRequest ? (
                            <span className={styles.logo} aria-hidden="true">
                                <LinkIcon href={run.url} isPullRequest />
                            </span>
                        ) : (
                            <Workflow size={14} className={cn(styles.logo, styles.workflowIcon)} aria-hidden="true" />
                        )
                    }
                    onAction={() => {
                        openEffects.openUrl(run.url);
                        onOpen?.();
                    }}
                >
                    <Text slot="label" className={styles.copy}>
                        <Text variant="sm" weight="medium" truncate title={run.title}>
                            <CiRunTitle run={run}>{run.title}</CiRunTitle>
                        </Text>
                        <Text variant="xs" color="secondary" className={styles.metadata}>
                            <span className={styles.source} title={subtitle}>
                                {subtitle}
                            </span>
                        </Text>
                    </Text>
                </GridListItem>
            </GridList>

            <Collapsible as="Fragment" open={open} onOpenChange={setExpanded}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <button
                                type="button"
                                className={styles.checksFooter}
                                aria-label={`${m.desktop_ci_checks_of({ title: run.title })}, ${summaryText}`}
                                aria-expanded={state.isExpanded}
                            >
                                <JobBars jobs={bars} className={styles.bars} />
                                <Text variant="xs" color={summaryColor} className={styles.checksSummary}>
                                    {summaryText}
                                </Text>
                                <ChevronDown
                                    size={10}
                                    className={styles.chevron}
                                    data-expanded={state.isExpanded || undefined}
                                    aria-hidden="true"
                                />
                            </button>
                        </CollapsibleTrigger>
                        <CollapsibleMotionContent>
                            {state.isExpanded && (
                                <div
                                    className={styles.detailsPanel}
                                    role="region"
                                    aria-label={m.desktop_ci_checks_of({ title: run.title })}
                                >
                                    <InlineChatRunDetails
                                        projectId={projectId}
                                        chatId={chatId}
                                        run={run}
                                        showCause={false}
                                        onClose={() => setExpanded(false)}
                                    />
                                </div>
                            )}
                        </CollapsibleMotionContent>
                    </>
                )}
            </Collapsible>
        </div>
    );
});
