import { browserStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:browser:import-welcome-dismissed';

export function shouldOfferBrowserImport(): boolean {
    return readStored(browserStorage(), KEY) !== true;
}

export function dismissBrowserImportOffer(): void {
    writeStored(browserStorage(), KEY, true);
}
