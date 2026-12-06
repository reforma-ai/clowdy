import { toast } from '@clowdy/components/Toast';
import { compareStructural, reaction } from 'mobx';
import { useEffect } from 'react';

import { browserDownloadPreference } from './browserDownloadPreference';

/** Tells the main process how downloads are saved and says when a file was saved without asking. Renders nothing. */
export function BrowserDownloads() {
    useEffect(() => {
        const browser = window.desktop?.browser;
        if (!browser?.setDownloads) return;
        const stop = reaction(
            () => browserDownloadPreference.preferences,
            preferences =>
                void browser.setDownloads?.(preferences).then(
                    ({ directory }) => browserDownloadPreference.setSavedIn(directory),
                    () => undefined
                ),
            { fireImmediately: true, equals: compareStructural }
        );
        const off = browser.onDownload?.(notice => {
            if (notice.state === 'failed') {
                toast.error({ message: `Couldn’t download ${notice.name}` });
                return;
            }
            toast.success({
                message: `Downloaded ${notice.name}`,
                action: { label: 'Show in folder', onPress: () => void browser.showDownload?.(notice.id) },
            });
        });
        return () => {
            stop();
            off?.();
        };
    }, []);
    return null;
}
