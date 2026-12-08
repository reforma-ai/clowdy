import { makeAutoObservable } from 'mobx';

import {
    DEFAULT_LINK_DESTINATIONS,
    destinationOf,
    type LinkDestination,
    type LinkDestinations,
    parseLinkDestinations,
} from '../../../shared/linkDestinations';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:browser:link-destinations';

/** The switch the two choices replaced: a person who turned it on or off keeps that answer for both kinds of link. */
const LEGACY_KEY = 'clowdy:browser:internal-links';

/** The stored choices, or the answer of the old switch when only that is stored, or the defaults. */
export function readLinkDestinations(storage: KeyValueStorage | undefined): LinkDestinations {
    const stored = parseLinkDestinations(readStored(storage, KEY));

    if (stored) return stored;

    const legacy = readStored(storage, LEGACY_KEY);

    if (typeof legacy === 'boolean') {
        const destination = legacy ? 'clowdy' : 'system';

        return { web: destination, local: destination };
    }

    return DEFAULT_LINK_DESTINATIONS;
}

class BrowserPreference {
    web: LinkDestination;
    local: LinkDestination;

    constructor() {
        ({ web: this.web, local: this.local } = readLinkDestinations(browserStorage()));
        makeAutoObservable(this);
    }

    get destinations(): LinkDestinations {
        return { web: this.web, local: this.local };
    }

    /** Where a link to this address opens. */
    destinationOf(url: string): LinkDestination {
        return destinationOf(this.destinations, url);
    }

    setWeb(destination: LinkDestination): void {
        this.web = destination;
        writeStored(browserStorage(), KEY, this.destinations);
    }

    setLocal(destination: LinkDestination): void {
        this.local = destination;
        writeStored(browserStorage(), KEY, this.destinations);
    }
}

export const browserPreference = new BrowserPreference();
