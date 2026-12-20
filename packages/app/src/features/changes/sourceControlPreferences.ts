import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, removeStored, writeStored } from '../../stores/storage';

import type { Transport } from '../../daemon/transport';

type AttributionTransport = Pick<Transport, 'getPullRequestAttribution' | 'setPullRequestAttribution'>;
type AutoSyncTransport = Pick<Transport, 'getGitAutoSync' | 'setGitAutoSync'>;

const COLLAPSE_DIFFS_KEY = 'clowdy:collapse-diffs-by-default';
// Keep the saved preference from the earlier Push after commit and merge setting.
const HIDE_VIEWED_KEY = 'clowdy:hide-viewed-by-default';
const WRAP_LINES_KEY = 'clowdy:wrap-lines-by-default';
const AUTO_SYNC_KEY = 'clowdy:push-after-commit-and-merge';
const AUTO_SYNC_MIGRATED_KEY = 'clowdy:git-auto-sync-migrated';
const SMART_MODE_KEY = 'clowdy:smart-mode';
const PR_ATTRIBUTION_KEY = 'clowdy:pull-request-attribution';

/** Source Control preferences for this device, shared by all projects. */
export class SourceControlPreferences {
    collapseDiffs: boolean;
    /** Where a place's Changes tab starts: with the viewed files left out of the list, and with long lines wrapped. The toolbar's own buttons are a choice for one place and override these. */
    hideViewed: boolean;
    wrapLines: boolean;
    autoSync: boolean;
    smartMode: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.collapseDiffs = readStored(storage, COLLAPSE_DIFFS_KEY) !== false;
        this.hideViewed = readStored(storage, HIDE_VIEWED_KEY) === true;
        this.wrapLines = readStored(storage, WRAP_LINES_KEY) === true;
        this.autoSync = readStored(storage, AUTO_SYNC_KEY) !== false;
        this.smartMode = readStored(storage, SMART_MODE_KEY) !== false;
        makeAutoObservable(this);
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

    setAutoSync(enabled: boolean): void {
        this.applyAutoSync(enabled);
        removeStored(this.#storage, AUTO_SYNC_MIGRATED_KEY);
    }

    applyAutoSync(enabled: boolean): void {
        this.autoSync = enabled;
        writeStored(this.#storage, AUTO_SYNC_KEY, enabled);
    }

    setSmartMode(enabled: boolean): void {
        this.smartMode = enabled;
        writeStored(this.#storage, SMART_MODE_KEY, enabled);
    }
}

export const sourceControlPreferences = new SourceControlPreferences(browserStorage());

/** Drop the legacy opt-out after the daemon has accepted a choice. A failed delete must not leave the opt-out to migrate again. */
function clearLegacyPullRequestAttribution(): void {
    const storage = browserStorage();
    removeStored(storage, PR_ATTRIBUTION_KEY);
    if (readStored(storage, PR_ATTRIBUTION_KEY) === false) writeStored(storage, PR_ATTRIBUTION_KEY, null);
}

/** Import an old opt-out only if the daemon has no explicit value. Keep a conflicting opt-out for the user to resolve. */
export async function currentPullRequestAttribution(transport: AttributionTransport): Promise<boolean> {
    const storage = browserStorage();
    if (readStored(storage, PR_ATTRIBUTION_KEY) === false) {
        const result = await transport.setPullRequestAttribution(false, true);
        if (result.enabled) throw new Error(m.desktop_git_attribution_preference_mismatch());
        clearLegacyPullRequestAttribution();
        return false;
    }
    return (await transport.getPullRequestAttribution()).enabled;
}

export async function savePullRequestAttribution(transport: AttributionTransport, enabled: boolean): Promise<boolean> {
    const result = await transport.setPullRequestAttribution(enabled);
    clearLegacyPullRequestAttribution();
    return result.enabled;
}

export async function syncGitAutoSync(
    transport: AutoSyncTransport,
    preferences: SourceControlPreferences = sourceControlPreferences
): Promise<boolean> {
    const storage = browserStorage();
    const migrated = storage?.getItem(AUTO_SYNC_MIGRATED_KEY) === '1';
    const stored = readStored(storage, AUTO_SYNC_KEY);
    if (!migrated && typeof stored === 'boolean') {
        const result = await transport.setGitAutoSync(stored, true);
        try {
            storage?.setItem(AUTO_SYNC_MIGRATED_KEY, '1');
        } catch {
            // Private browsing or full quota leaves the marker unset; migration is idempotent.
        }
        preferences.applyAutoSync(result.enabled);
        return result.enabled;
    }
    const result = await transport.getGitAutoSync();
    if (!migrated) {
        try {
            storage?.setItem(AUTO_SYNC_MIGRATED_KEY, '1');
        } catch {
            // Ignore storage write errors.
        }
    }
    preferences.applyAutoSync(result.enabled);
    return result.enabled;
}

export async function saveGitAutoSync(
    transport: AutoSyncTransport,
    enabled: boolean,
    preferences: SourceControlPreferences = sourceControlPreferences
): Promise<boolean> {
    const result = await transport.setGitAutoSync(enabled);
    const storage = browserStorage();
    try {
        storage?.setItem(AUTO_SYNC_MIGRATED_KEY, '1');
    } catch {
        // Ignore storage write errors.
    }
    preferences.applyAutoSync(result.enabled);
    return result.enabled;
}
