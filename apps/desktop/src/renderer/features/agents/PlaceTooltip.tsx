import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import styles from './ChatFolder.module.css';

export function PlaceTooltip({
    path,
    worktree,
    note,
    detached,
}: {
    path: string;
    worktree: boolean;
    note?: string;
    detached?: boolean;
}) {
    const transport = useOptionalPlaceTransport();
    return (
        <div className={styles.tooltip}>
            <span>{worktree ? 'Working in worktree' : 'Working in main worktree'}</span>
            <span className={styles.tooltipPath}>{tildePath(path, homeFolder.forTransport(transport))}</span>
            {note && <span>{note}</span>}
            {detached && <span>Detached HEAD</span>}
        </div>
    );
}
