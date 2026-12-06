import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { Globe } from '@clowdy/icons/14';

import { remoteEnvironments } from '../features/remote/remoteStore';
import { useRootStore } from '../stores';
import styles from './BrowserSitePreview.module.css';

import type { ReactNode } from 'react';

/**
 * The card of a site the agent opened: the screenshot of that very action (never an unrelated or newly fetched page), the page's title, its address and a
 * button that opens it in the browser of the side panel.
 */
export function BrowserSitePreview({ image, url, title }: { image?: ReactNode; url: string; title?: string }) {
    const root = useRootStore();
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const remoteLoopback =
        remoteEnvironments.remote &&
        (host === 'localhost' ||
            host.endsWith('.localhost') ||
            host === '[::1]' ||
            host === '[::]' ||
            host === '0.0.0.0' ||
            /^127(?:\.\d{1,3}){3}$/.test(host) ||
            /^\[::ffff:7f[0-9a-f]{2}:/i.test(host));
    return (
        <div className={styles.card}>
            <div className={styles.preview} data-empty={image ? undefined : true}>
                {image ?? <Globe aria-hidden />}
            </div>
            <div className={styles.details}>
                <div className={styles.text}>
                    <strong title={title}>{title || parsed.hostname}</strong>
                    <span>
                        {parsed.host}
                        {parsed.pathname === '/' ? '' : parsed.pathname}
                    </span>
                    {remoteLoopback && <span>Local address on the remote server</span>}
                </div>
                <Button
                    variant="filled"
                    color="secondary"
                    size="sm"
                    isDisabled={!window.desktop?.browser || !root.selectedProjectId || remoteLoopback}
                    disabledReason={
                        remoteLoopback ? 'Remote local addresses cannot be opened on this computer' : undefined
                    }
                    onPress={() => {
                        const projectId = root.selectedProjectId;
                        const browser = window.desktop?.browser;
                        if (!projectId || !browser) return;
                        root.ui.forProject(projectId).openSidePanelTab('browser');
                        void browser
                            .command({ type: 'new', url })
                            .catch(() => toast.error({ message: 'Couldn’t open the link' }));
                    }}
                >
                    Open
                </Button>
            </div>
        </div>
    );
}
