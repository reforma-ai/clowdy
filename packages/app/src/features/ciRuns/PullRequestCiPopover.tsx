import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import { Dialog } from 'react-aria-components';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectUi } from '../../stores';
import { appendTextIntoComposer, useHasComposer } from '../chats/composerBridge';
import { CiLinkButton, CiRunDetails, CiStateIcon, ciSummary } from './CiRunDetails';
import { fixRequest } from './ciRun';
import { cardViewOf, rememberCardView } from './ciRunMemory';
import styles from './PullRequestCiPopover.module.css';
import { rerunCi } from './rerunCi';
import { usePullRequestCi } from './usePullRequestCi';

import type { ProjectId } from '@clowdy/protocol';
import type { RefObject } from 'react';

/** As wide as the row it opens under, within what the names of the jobs need and what they can use. */
const WIDTH = 'clamp(17.5rem, var(--trigger-width), 22.5rem)';

export interface PullRequestCiPopoverProps {
    projectId: ProjectId;
    url: string;
    title: string;
    triggerRef: RefObject<Element | null>;
    onClose: () => void;
}

/** The CI of a pull request, opened from the counter in its row, which `triggerRef` is. It is read only while the popover is open. */
export function PullRequestCiPopover({ triggerRef, onClose, ...ci }: PullRequestCiPopoverProps) {
    return (
        <Popover
            triggerRef={triggerRef}
            isOpen
            onOpenChange={open => !open && onClose()}
            placement="bottom end"
            offset={4}
            spacing="none"
            style={{ width: WIDTH, maxWidth: WIDTH }}
        >
            <Dialog className={styles.dialog} aria-label={m.desktop_ci_checks_of({ title: ci.title })}>
                <PullRequestCi {...ci} onClose={onClose} />
            </Dialog>
        </Popover>
    );
}

const PullRequestCi = observer(function PullRequestCi({
    projectId,
    url,
    title,
    onClose,
}: Omit<PullRequestCiPopoverProps, 'triggerRef'>) {
    const transport = usePlaceTransport();
    const ui = useProjectUi();
    const hasComposer = useHasComposer();
    const { run, failed, refresh } = usePullRequestCi(projectId, url);
    const [openJobs, setOpenJobs] = useState(() => cardViewOf(url).jobs);

    const fix = async () => {
        if (!run || !appendTextIntoComposer(fixRequest(run))) return;
        ui.showChat();
        onClose();
    };
    const rerun = () =>
        rerunCi(async () => {
            await transport.rerunPullRequestCi(projectId, url);
            await refresh();
        });

    return (
        <>
            <div className={styles.header}>
                {run && <CiStateIcon state={run.state} />}
                <Text variant="xs" weight="medium" truncate className={styles.title} title={title}>
                    {title}
                </Text>
                {run && (
                    <Text variant="xs" color={run.state === 'failed' ? 'danger' : 'secondary'}>
                        {ciSummary(run)}
                    </Text>
                )}
                <CiLinkButton url={url} title={title} isPullRequest />
            </div>
            {run ? (
                <CiRunDetails
                    run={run}
                    openJobs={openJobs}
                    onOpenJobsChange={jobs => {
                        rememberCardView(url, { jobs });
                        setOpenJobs(jobs);
                    }}
                    onFix={run.state === 'failed' && hasComposer ? fix : undefined}
                    onRerun={run.canRerun ? rerun : undefined}
                />
            ) : (
                <Text variant="xs" color="secondary" className={styles.note} role="status">
                    {failed ? (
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
