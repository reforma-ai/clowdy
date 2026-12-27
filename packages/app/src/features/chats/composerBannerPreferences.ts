import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** The status blocks of a chat: the work in progress, the changes of the last run, tasks and step checklist. */
export type SummaryBlock = 'agents' | 'changes' | 'tasks' | 'workProgress';

export const SUMMARY_BLOCKS: readonly SummaryBlock[] = ['agents', 'changes', 'tasks', 'workProgress'];
export type BannerVisibility = 'when-info-closed' | 'always' | 'hidden';

const KEYS: Record<SummaryBlock, string> = {
    agents: 'clowdy:show-composer-agents',
    changes: 'clowdy:show-composer-changes',
    tasks: 'clowdy:show-composer-tasks',
    workProgress: 'clowdy:show-composer-work-progress',
};

/** Whether each status block of a chat stands above the message box on this device. The summary popover holds them all whatever this says. */
export class ComposerBannerPreferences {
    above: Record<SummaryBlock, BannerVisibility>;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        const read = (block: SummaryBlock, defaultShown: boolean): BannerVisibility => {
            const stored = readStored(storage, KEYS[block]);
            if (stored === 'when-info-closed' || stored === 'always' || stored === 'hidden') return stored;
            if (stored === true) return 'when-info-closed';
            if (stored === false) return 'hidden';
            return defaultShown ? 'when-info-closed' : 'hidden';
        };
        this.above = {
            agents: read('agents', true),
            changes: read('changes', false),
            tasks: read('tasks', true),
            workProgress: read('workProgress', true),
        };
        makeAutoObservable(this);
    }

    isShownAbove(block: SummaryBlock, infoOpen = false): boolean {
        const visibility = this.above[block];
        return visibility === 'always' || (visibility === 'when-info-closed' && !infoOpen);
    }

    setVisibility(block: SummaryBlock, visibility: BannerVisibility): void {
        this.above[block] = visibility;
        writeStored(this.#storage, KEYS[block], visibility);
    }
}

export const composerBannerPreferences = new ComposerBannerPreferences(browserStorage());
