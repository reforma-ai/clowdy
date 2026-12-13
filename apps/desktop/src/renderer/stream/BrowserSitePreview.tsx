import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Globe } from '@clowdy/icons/14';
import { use, useId } from 'react';

import { usePlaceTransport } from '../daemon/usePlaceTransport';
import { isRemoteDaemon } from '../features/remote/useRemoteMode';
import { useRootStore } from '../stores';
import { useBrowserEnabled } from '../stores/useBrowserEnabled';
import styles from './BrowserSitePreview.module.css';
import { StreamLinksContext } from './StreamLinks';

import type { ReactNode } from 'react';

/**
 * The card of a site the agent opened: the screenshot of that very action (never an unrelated or newly fetched page), the page's title and its address. The whole card is the
 * button that opens the site in the browser of the side panel (the title is the button, its box stretches over the card), so the picture on it is only a picture.
 * When the card knows the tab the agent opened the site in (`tabId`) and that tab is still among the browser's tabs, the card shows that very tab, with whatever it holds
 * now, instead of opening the address again. With the built-in browser turned off in Settings the card, which an earlier turn left in the chat, opens the site in the
 * system browser instead.
 */
export function BrowserSitePreview({
    image,
    url,
    title,
    tabId,
}: {
    image?: ReactNode;
    url: string;
    title?: string;
    tabId?: string;
}) {
    const root = useRootStore();
    const transport = usePlaceTransport();
    const enabled = useBrowserEnabled();
    const { machineContentUnavailable } = use(StreamLinksContext);
    const addressId = useId();
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const remoteLoopback =
        isRemoteDaemon(transport) &&
        (host === 'localhost' ||
            host.endsWith('.localhost') ||
            host === '[::1]' ||
            host === '[::]' ||
            host === '0.0.0.0' ||
            /^127(?:\.\d{1,3}){3}$/.test(host) ||
            /^\[::ffff:7f[0-9a-f]{2}:/i.test(host));
    const unavailable =
        machineContentUnavailable ||
        (enabled ? !window.desktop?.browser || !root.selectedProjectId || remoteLoopback : remoteLoopback);
    const name = title || parsed.hostname;
    const action = enabled ? m.desktop_conversation_open_in_browser() : m.desktop_conversation_open_in_system_browser();
    if (machineContentUnavailable)
        return (
            <span title={url}>
                {name} — {url}
            </span>
        );
    const open = () => {
        if (unavailable) return;
        if (!enabled) {
            window.open(url, '_blank', 'noopener');
            return;
        }
        const projectId = root.selectedProjectId;
        const browser = window.desktop?.browser;
        if (!projectId || !browser) return;
        root.ui.forProject(projectId).openSidePanelTab('browser');
        void browser
            .command({ type: 'revealOrOpen', space: projectId, url, ...(tabId && { id: tabId }) })
            .catch(() => toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() }));
    };

    return (
        <div
            className={styles.card}
            title={
                remoteLoopback
                    ? m.desktop_conversation_remote_local_addresses_cannot_be_opened_on_this_computer()
                    : undefined
            }
        >
            <div className={styles.preview} data-empty={image ? undefined : true}>
                {image ?? <Globe aria-hidden />}
            </div>
            <div className={styles.text}>
                <button
                    type="button"
                    className={styles.press}
                    disabled={unavailable}
                    aria-label={m.desktop_open_name({ name: name })}
                    aria-describedby={addressId}
                    onClick={open}
                >
                    <strong title={title}>{name}</strong>
                </button>
                <span id={addressId}>
                    {parsed.host}
                    {parsed.pathname === '/' ? '' : parsed.pathname}
                </span>
                {remoteLoopback && <span>{m.desktop_conversation_local_address_on_the_remote_server()}</span>}
            </div>
            {/* The title is the card's one stop for the keyboard and the screen reader; this button is the same press, set above the card's stretched title. */}
            <span className={styles.arrow} aria-hidden>
                <Button
                    className={styles.labelled}
                    size="sm"
                    variant="filled"
                    color="secondary"
                    excludeFromTabOrder
                    isDisabled={unavailable}
                    onPress={open}
                >
                    {action}
                    <ArrowUpRight />
                </Button>
                {/* Where the card is too narrow for the words, the arrow alone stands in. */}
                <Button
                    className={styles.bare}
                    aria-label={action}
                    iconOnly
                    size="sm"
                    variant="filled"
                    color="secondary"
                    excludeFromTabOrder
                    isDisabled={unavailable}
                    onPress={open}
                >
                    <ArrowUpRight />
                </Button>
            </span>
        </div>
    );
}
