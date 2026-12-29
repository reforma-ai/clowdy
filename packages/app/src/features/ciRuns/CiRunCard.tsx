import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { Text } from '@clowdy/components/Text';
import { useState } from 'react';

import { ComposerBanner, ComposerBannerHeader } from '../chats/ComposerBanner';
import styles from './CiRunCard.module.css';
import { CiLinkButton, CiRunDetails, CiRunSummary, CiStateIcon, causeOf } from './CiRunDetails';
import { cardViewOf, rememberCardView } from './ciRunMemory';

import type { ChatCiRun } from '@clowdy/protocol';

/**
 * CI the chat follows: open while it works or when it failed, one line once it passed, unless the person opened or closed it or is in it. Without a handler its button is not there.
 */
export function CiRunCard({
    run,
    onFix,
    onRerun,
}: {
    run: ChatCiRun;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
}) {
    const settled = run.state === 'passed' || run.state === 'cancelled';
    const cause = causeOf(run);
    const [view, setView] = useState(() => cardViewOf(run.id));
    const change = (next: Partial<typeof view>) => {
        const changed = { ...view, ...next };

        rememberCardView(run.id, changed);
        setView(changed);
    };

    return (
        // Its own box: a banner right after another joins it and loses its top corners.
        <div>
            <ComposerBanner role="group" className={styles.card} aria-label={run.title}>
                <Collapsible as="Fragment" open={view.open ?? !settled} onOpenChange={open => change({ open })}>
                    {({ state }) => (
                        <>
                            <CollapsibleTrigger asChild>
                                <ComposerBannerHeader
                                    icon={<CiStateIcon state={run.state} />}
                                    expanded={state.isExpanded}
                                    summary={
                                        <>
                                            {cause && (
                                                <Text variant="xs" color="secondary" className={styles.cause}>
                                                    {cause}
                                                </Text>
                                            )}
                                            <CiRunSummary run={run} besideMark />
                                        </>
                                    }
                                    action={
                                        <CiLinkButton
                                            url={run.url}
                                            title={run.title}
                                            isPullRequest={run.kind === 'checks'}
                                        />
                                    }
                                >
                                    {run.title}
                                </ComposerBannerHeader>
                            </CollapsibleTrigger>
                            <CollapsibleMotionContent>
                                {cause && (
                                    <Text variant="xs" color="secondary" className={styles.causeLine}>
                                        {cause}
                                    </Text>
                                )}
                                <CiRunDetails
                                    run={run}
                                    openJobs={view.jobs}
                                    onOpenJobsChange={jobs => change({ jobs })}
                                    // Who reads the jobs is not to lose them when the run ends.
                                    onJobsFocus={() => view.open === undefined && change({ open: true })}
                                    onFix={onFix}
                                    onRerun={onRerun}
                                />
                            </CollapsibleMotionContent>
                        </>
                    )}
                </Collapsible>
            </ComposerBanner>
        </div>
    );
}
