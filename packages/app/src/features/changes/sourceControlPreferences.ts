import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, removeStored, writeStored } from '../../stores/storage';

import type { Transport } from '../../daemon/transport';

type AttributionTransport = Pick<Transport, 'getPullRequestAttribution' | 'setPullRequestAttribution' | 'isLocal'>;

const COLLAPSE_DIFFS_KEY = 'clowdy:collapse-diffs-by-default';
const HIDE_VIEWED_KEY = 'clowdy:hide-viewed-by-default';
const WRAP_LINES_KEY = 'clowdy:wrap-lines-by-default';
const SMART_MODE_KEY = 'clowdy:smart-mode';
const PR_ATTRIBUTION_KEY = 'clowdy:pull-request-attribution';

/** Source Control preferences of the person, the same for every Space and device. */
export class SourceControlPreferences {
    collapseDiffs = true;
    /** Where a place's Changes tab starts: with the viewed files left out of the list, and with long lines wrapped. The toolbar's own buttons are a choice for one place and override these. */
    hideViewed = false;
    wrapLines = false;
    smartMode = true;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        this.collapseDiffs = readStored(this.#storage, COLLAPSE_DIFFS_KEY) !== false;
        this.hideViewed = readStored(this.#storage, HIDE_VIEWED_KEY) === true;
        this.wrapLines = readStored(this.#storage, WRAP_LINES_KEY) === true;
        this.smartMode = readStored(this.#storage, SMART_MODE_KEY) !== false;
    }

    setCollapseDiffs(collapse: boolean): void {
        this.collapseDiffs = collapse;
        writeStored(this.#storage, COLLAPSE_DIFFS_KEY, collapse);
    }

    setHideViewed(hide: boolean): void {
        this.hideViewed = hide;
        writeStored(this.#storage, HIDE_VIEWED_KEY, hide);
    }

    setWrapLines(wrap: boolean): void {
        this.wrapLines = wrap;
        writeStored(this.#storage, WRAP_LINES_KEY, wrap);
    }

    setSmartMode(enabled: boolean): void {
        this.smartMode = enabled;
        writeStored(this.#storage, SMART_MODE_KEY, enabled);
    }
}

export const sourceControlPreferences = new SourceControlPreferences(browserStorage());
followPreferences([COLLAPSE_DIFFS_KEY, HIDE_VIEWED_KEY, WRAP_LINES_KEY, SMART_MODE_KEY], () =>
    sourceControlPreferences.reload()
);

/** Drop the legacy opt-out after the daemon has accepted a choice. A failed delete must not leave the opt-out to migrate again. */
function clearLegacyPullRequestAttribution(): void {
    const storage = browserStorage();
    removeStored(storage, PR_ATTRIBUTION_KEY);
    if (readStored(storage, PR_ATTRIBUTION_KEY) === false) writeStored(storage, PR_ATTRIBUTION_KEY, null);
}

/** Import an old opt-out only into this computer, where it was made, and only if its daemon has no explicit value. Keep a conflicting opt-out for the user to resolve. */
export async function currentPullRequestAttribution(transport: AttributionTransport): Promise<boolean> {
    const storage = browserStorage();
    if (transport.isLocal && readStored(storage, PR_ATTRIBUTION_KEY) === false) {
        const result = await transport.setPullRequestAttribution(false, true);
        if (result.enabled) throw new Error(m.desktop_git_attribution_preference_mismatch());
        clearLegacyPullRequestAttribution();
        return false;
    }
    return (await transport.getPullRequestAttribution()).enabled;
}

export async function savePullRequestAttribution(transport: AttributionTransport, enabled: boolean): Promise<boolean> {
    const result = await transport.setPullRequestAttribution(enabled);
    if (transport.isLocal) clearLegacyPullRequestAttribution();
    return result.enabled;
}
