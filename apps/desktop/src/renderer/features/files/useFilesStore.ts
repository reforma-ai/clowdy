import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { browserStorage } from '../../stores/storage';
import { FilesStore } from './FilesStore';

import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

const stores = new WeakMap<Transport, FilesStore>();

/** The files store for a daemon transport (defaults to the active place's bound transport). */
export function filesStoreOf(root: RootStore, transport: Transport = root.transportFor()): FilesStore {
    let store = stores.get(transport);

    if (!store) {
        store = new FilesStore(transport, browserStorage());
        stores.set(transport, store);
    }

    return store;
}

/** The files store for the active place's daemon transport. */
export function useFilesStore(): FilesStore {
    return filesStoreOf(useRootStore(), usePlaceTransport());
}
