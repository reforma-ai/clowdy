import { BrowserDownloads } from '../features/browser/BrowserDownloads';
import { BrowserLinks } from '../features/browser/BrowserLinks';
import { BrowserPreview } from '../features/browser/BrowserPreview';
import { SettingsDialog } from '../features/settings';
import { SpacePlacement } from '../features/spaceFolders/spacePlacement';
import { ChordHud } from '../hotkeys';
import { DeviceStatusToast } from './DeviceStatusToast';
import { FindBar } from './FindBar';

/** What is over the page or runs beside it, whichever shell the window has. */
export function ShellOverlays() {
    return (
        <>
            <BrowserLinks />
            <BrowserDownloads />
            <BrowserPreview />
            <DeviceStatusToast />
            <SpacePlacement />
            <ChordHud />
            <FindBar />
            <SettingsDialog />
        </>
    );
}
