import { toast } from '@clowdy/components/Toast';
import { compareStructural, reaction } from 'mobx';
import { useEffect } from 'react';

import { SYSTEM_LINK_DESTINATIONS } from '../../../shared/linkDestinations';
import { useRootStore } from '../../stores';
import { browserPreference } from './browserPreference';

export function BrowserLinks() {
    const root = useRootStore();
    useEffect(() => {
        const browser = window.desktop?.browser;
        if (!browser) return;
        const stop = reaction(
            // Without a space open there is no panel to show a link in.
            () => (root.selectedProjectId ? browserPreference.destinations : SYSTEM_LINK_DESTINATIONS),
            destinations => void browser.setLinkDestinations(destinations),
            { fireImmediately: true, equals: compareStructural }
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
            void browser.setLinkDestinations(SYSTEM_LINK_DESTINATIONS);
        };
    }, [root]);
    return null;
}
