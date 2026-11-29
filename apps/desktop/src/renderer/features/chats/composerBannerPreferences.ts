import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** The status blocks of a chat: the work in progress, the changes of the last run and the tasks. */
export type SummaryBlock = 'agents' | 'changes' | 'tasks';

export const SUMMARY_BLOCKS: readonly SummaryBlock[] = ['agents', 'changes', 'tasks'];

const KEYS: Record<SummaryBlock, string> = {
    agents: 'clowdy:show-composer-agents',
    changes: 'clowdy:show-composer-changes',
    tasks: 'clowdy:show-composer-tasks',
};

/** Whether each status block of a chat stands above the message box on this device. The summary popover holds them all whatever this says. */
export class ComposerBannerPreferences {
    above: Record<SummaryBlock, boolean>;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.above = {
            agents: readStored(storage, KEYS.agents) !== false,
            changes: readStored(storage, KEYS.changes) !== false,
            tasks: readStored(storage, KEYS.tasks) !== false,
        };
        makeAutoObservable(this);
    }

    isShownAbove(block: SummaryBlock): boolean {
        return this.above[block];
    }

    setShownAbove(block: SummaryBlock, shown: boolean): void {
        this.above[block] = shown;
        writeStored(this.#storage, KEYS[block], shown);
    }
}

export const composerBannerPreferences = new ComposerBannerPreferences(browserStorage());
