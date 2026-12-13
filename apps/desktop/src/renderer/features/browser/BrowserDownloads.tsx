import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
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
                toast.error({ message: m.desktop_connections_couldn_t_download_v0({ v0: notice.name }) });
                return;
            }
            toast.success({
                message: m.desktop_connections_downloaded_v0({ v0: notice.name }),
                action: {
                    label: m.desktop_connections_show_in_folder(),
                    onPress: () => void browser.showDownload?.(notice.id),
                },
            });
        });
        return () => {
            stop();
            off?.();
        };
    }, []);
    return null;
}
