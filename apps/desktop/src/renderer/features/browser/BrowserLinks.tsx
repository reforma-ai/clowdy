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
        const off = browser.onOpenLink(url => {
            const projectId = root.selectedProjectId;
            if (!projectId) return;
            root.ui.forProject(projectId).openSidePanelTab('browser');
            void browser.command({ type: 'new', url }).catch(() => toast.error({ message: 'Couldn’t open the link' }));
        });
        return () => {
            stop();
            off();
            void browser.setOpenLinksInternally(false);
        };
    }, [root]);
    return null;
}
