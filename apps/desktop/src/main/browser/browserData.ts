import type { ClearDataOptions, Session } from 'electron';
import type { BrowsingDataChoice } from '../../shared/browsingData';

type DataType = NonNullable<ClearDataOptions['dataTypes']>[number];

/** What a site keeps on this computer besides its cookies; Chromium's "cookies and other site data". */
const SITE_DATA: DataType[] = ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'webSQL', 'fileSystems'];

/**
 * Deletes what the browser's own session stored, for all time: Electron cannot clear by period. The app's window has a session of its own, which this does
 * not touch, and neither the open tabs nor the list of them.
 */
export async function clearBrowsingData(
    session: Pick<Session, 'clearData' | 'clearAuthCache'>,
    choice: BrowsingDataChoice
): Promise<void> {
    const dataTypes: DataType[] = [...(choice.cookies ? SITE_DATA : []), ...(choice.cache ? (['cache'] as const) : [])];

    if (dataTypes.length === 0) return;

    await session.clearData({ dataTypes });

    // A site's own sign-in, the one the browser asks a name and a password for, is kept apart from cookies.
    if (choice.cookies) await session.clearAuthCache();
}
