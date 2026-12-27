import { Shimmer } from '@clowdy/components/Shimmer';
import * as m from '@clowdy/i18n/messages';
import { use } from 'react';

import { WorkingIndicator as ProgressLoader } from '../shared/WorkingIndicator';
import { StreamLinksContext } from './StreamLinks';
import { toolHeaderLabel } from './ToolCard';
import styles from './ToolCard.module.css';

import type { StreamItemBody } from '@clowdy/protocol';

/** The progress loader and the latest hidden tool, or the run's status when there is no tool to preview. */
export function WorkingLine({
    text = m.desktop_conversation_working(),
    tool,
}: {
    text?: string;
    tool?: Extract<StreamItemBody, { kind: 'tool' }>;
}) {
    const { cwd } = use(StreamLinksContext);
    const header = tool ? toolHeaderLabel(tool, cwd) : undefined;
    const label = header ? header.verb || m.desktop_conversation_running_command() : text;
    const target = header?.target;

    return (
        <div className={styles.root} role="status" aria-label={target ? `${label} ${target}` : label} data-unconnected>
            <div className={styles.header} style={{ cursor: 'default' }}>
                <span className={styles.icon}>
                    <ProgressLoader size={14} aria-hidden />
                </span>
                <span className={styles.headerText}>
                    <Shimmer as="span" className={styles.label} duration={1}>
                        {label}
                    </Shimmer>
                    {target && <code className={styles.chip}>{target}</code>}
                </span>
            </div>
        </div>
    );
}
