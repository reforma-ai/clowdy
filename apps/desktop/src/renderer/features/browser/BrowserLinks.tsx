import { toast } from '@clowdy/components/Toast';
import { reaction } from 'mobx';
import { useEffect } from 'react';

import { useRootStore } from '../../stores';
import { browserPreference } from './browserPreference';

export function BrowserLinks() {
    const root = useRootStore();
    useEffect(() => {
        const browser = window.desktop?.browser;
        if (!browser) return;
        const stop = reaction(
            () => browserPreference.internal && Boolean(root.selectedProjectId),
            enabled => void browser.setOpenLinksInternally(enabled),
            { fireImmediately: true }
        );
        // The browser shows the tabs of the space the window shows, and a tab opened now belongs to it.
        const stopSpace = reaction(
            () => root.selectedProjectId ?? null,
            space => void browser.command({ type: 'space', space }).catch(() => undefined),
            { fireImmediately: true }
        );
        const stopChat = reaction(
            () => (root.selectedProjectId ? root.ui.forProject(root.selectedProjectId).chatId : null),
            chatId => void browser.setActiveChat?.(chatId),
            { fireImmediately: true }
        );
        const off = browser.onOpenLink(url => {
            const projectId = root.selectedProjectId;
            if (!projectId) return;
            root.ui.forProject(projectId).openSidePanelTab('browser');
            void browser.command({ type: 'new', url }).catch(() => toast.error({ message: 'Couldn’t open the link' }));
        });
        const offControl = browser.onControlRequested?.(chatId => {
            const projectId = root.selectedProjectId;
            if (projectId && root.ui.forProject(projectId).chatId === chatId)
                root.ui.forProject(projectId).openSidePanelTab('browser');
        });
        return () => {
            stop();
            stopSpace();
            stopChat();
            off();
            offControl?.();
            void browser.setOpenLinksInternally(false);
        };
    }, [root]);
    return null;
}
