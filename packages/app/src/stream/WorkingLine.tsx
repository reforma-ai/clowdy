import * as m from '@clowdy/i18n/messages';
import { ProgressLoader } from '@clowdy/icons/assets';

import { gitCommand } from './gitActivity';
import styles from './ToolCard.module.css';
import { describeTool } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';

/** The progress loader and the latest hidden tool, or the run's status when there is no tool to preview. */
export function WorkingLine({
    text = m.desktop_conversation_working(),
    tool,
}: {
    text?: string;
    tool?: Extract<StreamItemBody, { kind: 'tool' }>;
}) {
    const git = tool ? gitCommand(tool.name, tool.input) : undefined;
    const view = tool && !git ? describeTool(tool.name, tool.input) : undefined;
    const label = git ? git.title : view ? view.verb || m.desktop_conversation_running_command() : text;
    const target = git ? git.target : view?.target;

    return (
        <div className={styles.root} role="status" aria-label={target ? `${label} ${target}` : label} data-unconnected>
            <div className={styles.header} style={{ cursor: 'default' }}>
                <span className={styles.icon}>
                    <ProgressLoader size={14} aria-hidden />
                </span>
                <span className={styles.headerText}>
                    <span className={styles.label}>{label}</span>
                    {target && <code className={styles.chip}>{target}</code>}
                </span>
            </div>
        </div>
    );
}
