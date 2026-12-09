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

/** The stored choices, or the defaults. */
export function readLinkDestinations(storage: KeyValueStorage | undefined): LinkDestinations {
    return parseLinkDestinations(readStored(storage, KEY)) ?? DEFAULT_LINK_DESTINATIONS;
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
