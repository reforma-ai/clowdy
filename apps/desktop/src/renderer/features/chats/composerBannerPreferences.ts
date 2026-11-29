import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** The status blocks of a chat: the work in progress, the changes of the last run and the tasks. */
export type SummaryBlock = 'agents' | 'changes' | 'tasks';

/** Where a block is drawn: above the message box, in the summary popover of the chat header, or nowhere. */
export type BlockPlace = 'composer' | 'summary' | 'hidden';

export const SUMMARY_BLOCKS: readonly SummaryBlock[] = ['agents', 'changes', 'tasks'];

const PLACES: readonly BlockPlace[] = ['composer', 'summary', 'hidden'];

const PLACE_KEYS: Record<SummaryBlock, string> = {
    agents: 'clowdy:summary-place-agents',
    changes: 'clowdy:summary-place-changes',
    tasks: 'clowdy:summary-place-tasks',
};

/** The switches the places replaced, read only to carry a choice over: a stored `false` hid the block. The running agents never had one. */
const SWITCH_KEYS: Partial<Record<SummaryBlock, string>> = {
    changes: 'clowdy:show-composer-changes',
    tasks: 'clowdy:show-composer-tasks',
};

function readPlace(storage: KeyValueStorage | undefined, block: SummaryBlock): BlockPlace {
    const stored = readStored(storage, PLACE_KEYS[block]);
    const place = PLACES.find(candidate => candidate === stored);

    if (place) return place;

    const switchKey = SWITCH_KEYS[block];

    return switchKey && readStored(storage, switchKey) === false ? 'hidden' : 'composer';
}

/** The place of each status block of a chat on this device. Every block starts above the message box. */
export class ComposerBannerPreferences {
    places: Record<SummaryBlock, BlockPlace>;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.places = {
            agents: readPlace(storage, 'agents'),
            changes: readPlace(storage, 'changes'),
            tasks: readPlace(storage, 'tasks'),
        };
        makeAutoObservable(this);
    }

    placeOf(block: SummaryBlock): BlockPlace {
        return this.places[block];
    }

    setPlace(block: SummaryBlock, place: BlockPlace): void {
        this.places[block] = place;
        writeStored(this.#storage, PLACE_KEYS[block], place);
    }
}

export const composerBannerPreferences = new ComposerBannerPreferences(browserStorage());
