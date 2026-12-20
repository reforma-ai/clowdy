import { formatDuration } from '../../shared';
import { useNow } from '../../shared/useNow';

/** How long ago `since` was, as `2m 14s`, counting every second while it is on screen: how long a lost connection has been down. */
export function Elapsed({ since }: { since: number }) {
    const now = useNow(1_000);

    return <>{formatDuration(now - since)}</>;
}
