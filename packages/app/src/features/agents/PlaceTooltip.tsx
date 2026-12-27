import * as m from '@clowdy/i18n/messages';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import styles from './ChatFolder.module.css';

export function PlaceTooltip({
    path,
    worktree,
    note,
    detached,
    branch,
}: {
    path: string;
    worktree: boolean;
    note?: string;
    detached?: boolean;
    branch?: string;
}) {
    const transport = useOptionalPlaceTransport();
    return (
        <div className={styles.tooltip}>
            <span>
                {worktree
                    ? m.desktop_conversation_working_in_worktree()
                    : m.desktop_conversation_working_in_main_worktree()}
            </span>
            <span className={styles.tooltipPath}>{tildePath(path, homeFolder.forTransport(transport))}</span>
            {note && <span>{note}</span>}
            {detached && <span>{m.desktop_conversation_detached_head()}</span>}
            {branch && <span>{branch}</span>}
        </div>
    );
}
