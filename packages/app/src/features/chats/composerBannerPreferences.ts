import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** The status blocks of a chat above the composer: the work in progress, tasks, step checklist and CI runs. */
export type SummaryBlock = 'agents' | 'tasks' | 'workProgress' | 'ci';

export const SUMMARY_BLOCKS: readonly SummaryBlock[] = ['agents', 'tasks', 'workProgress', 'ci'];
export type BannerVisibility = 'when-info-closed' | 'always' | 'hidden';

const KEYS: Record<SummaryBlock, string> = {
    agents: 'clowdy:show-composer-agents',
    tasks: 'clowdy:show-composer-tasks',
    workProgress: 'clowdy:show-composer-work-progress',
    ci: 'clowdy:show-composer-ci',
};

/** Whether each status block of a chat stands above the message box. The summary popover holds them all whatever this says. */
export class ComposerBannerPreferences {
    above: Record<SummaryBlock, BannerVisibility>;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.above = this.#read();
        makeAutoObservable(this);
    }

    reload(): void {
        this.above = this.#read();
    }

    #read(): Record<SummaryBlock, BannerVisibility> {
        const read = (block: SummaryBlock): BannerVisibility => {
            const stored = readStored(this.#storage, KEYS[block]);
            if (stored === 'when-info-closed' || stored === 'always' || stored === 'hidden') return stored;
            if (stored === true) return 'when-info-closed';
            if (stored === false) return 'hidden';
            return 'when-info-closed';
        };
        return {
            agents: read('agents'),
            tasks: read('tasks'),
            workProgress: read('workProgress'),
            ci: read('ci'),
        };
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
followPreferences(Object.values(KEYS), () => composerBannerPreferences.reload());
