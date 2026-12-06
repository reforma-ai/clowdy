import { makeAutoObservable } from 'mobx';

import {
    DEFAULT_DOWNLOAD_PREFERENCES,
    type DownloadPreferences,
    parseDownloadPreferences,
} from '../../../shared/browserDownloads';
import { browserStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:browser:downloads';

/** How the browser saves a download, as the person chose it; the window keeps it and tells the main process. */
class BrowserDownloadPreference {
    askWhere: boolean;
    /** A folder the person chose, or `null` for the system's Downloads folder. */
    directory: string | null;
    /** The folder files go to now, as the main process answers; unknown until it has. */
    savedIn: string | null = null;

    constructor() {
        ({ askWhere: this.askWhere, directory: this.directory } =
            parseDownloadPreferences(readStored(browserStorage(), KEY)) ?? DEFAULT_DOWNLOAD_PREFERENCES);
        makeAutoObservable(this);
    }

    get preferences(): DownloadPreferences {
        return { askWhere: this.askWhere, directory: this.directory };
    }

    setAskWhere(askWhere: boolean): void {
        this.askWhere = askWhere;
        writeStored(browserStorage(), KEY, this.preferences);
    }

    setDirectory(directory: string | null): void {
        this.directory = directory;
        writeStored(browserStorage(), KEY, this.preferences);
    }

    setSavedIn(savedIn: string): void {
        this.savedIn = savedIn;
    }
}

export const browserDownloadPreference = new BrowserDownloadPreference();
