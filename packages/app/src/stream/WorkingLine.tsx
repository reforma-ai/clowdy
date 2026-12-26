import * as m from '@clowdy/i18n/messages';

import { WorkingIndicator as ProgressLoader } from '../shared/WorkingIndicator';
import { shellActivity, shellActivityLabel } from './shellActivity';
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
    const view = tool ? describeTool(tool.name, tool.input) : undefined;
    const shell = tool && !view?.fileOperation ? shellActivity(tool.name, tool.input) : undefined;
    const label = shell
        ? shellActivityLabel(shell, view?.icon === 'terminal' ? view.verb : undefined)
        : view
          ? view.verb || m.desktop_conversation_running_command()
          : text;
    const target = shell ? (shell.actions.length === 1 ? shell.actions[0].target : undefined) : view?.target;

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
