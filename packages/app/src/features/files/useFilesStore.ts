import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { browserStorage } from '../../stores/storage';
import { FilesStore } from './FilesStore';

import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

const stores = new WeakMap<Transport, FilesStore>();
/** The same stores, to go through: a store goes with its transport. */
const made = new Set<WeakRef<FilesStore>>();

/** The files store for a daemon transport (defaults to the active place's bound transport). */
export function filesStoreOf(root: RootStore, transport: Transport = root.transportFor()): FilesStore {
    let store = stores.get(transport);

    if (!store) {
        store = new FilesStore(transport, browserStorage());
        stores.set(transport, store);
        made.add(new WeakRef(store));
    }

    return store;
}

/** How many open files of the window, on any device, have edits that are not saved: a reload loses them. */
export function unsavedFileCount(): number {
    let count = 0;
    for (const store of made) count += store.deref()?.unsavedCount ?? 0;
    return count;
}

/** The files store for the active place's daemon transport. */
export function useFilesStore(): FilesStore {
    return filesStoreOf(useRootStore(), usePlaceTransport());
}
