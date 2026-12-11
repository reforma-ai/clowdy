import { useRootStore } from '../stores';

import type { Transport } from './transport';

/** Returns the daemon transport for the active place (rebound per worktree in Stage D). */
export function usePlaceTransport(): Transport {
    return useRootStore().transport;
}
