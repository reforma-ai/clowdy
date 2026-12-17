import { Button } from '@clowdy/components/Button';
import { PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { EditPen } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { StatusDot } from '../../shared/StatusDot';
import { ActivityMenuBody } from '../../shell/ActivityStatus';
import { useRootStore } from '../../stores';
import { isNativePlacement, notificationPreferences } from '../notifications/notificationPreferences';
import styles from './ActivityPopover.module.css';

const POPOVER_URL = 'app://clowdy/ask-overlay.html';
const POPOVER_NAME = 'clowdy-activity-popover';

function ClowdyGlyph() {
    return (
        <svg width="14" height="14" viewBox="0 0 1024 1024" fill="none" aria-hidden="true">
            <path
                d="M221.867 512C221.867 430.238 242.344 358.256 293.473 307.127C344.602 255.998 416.584 235.52 498.347 235.52H696.32C728.367 235.52 754.347 261.499 754.347 293.547C754.347 325.594 728.367 351.573 696.32 351.573H498.347C434.473 351.573 397.229 367.505 375.54 389.193C353.851 410.882 337.92 448.127 337.92 512C337.92 575.873 353.851 613.118 375.54 634.807C397.229 656.495 434.473 672.427 498.347 672.427H696.32C728.367 672.427 754.347 698.406 754.347 730.453C754.347 762.501 728.367 788.48 696.32 788.48H498.347C416.584 788.48 344.602 768.003 293.473 716.873C242.344 665.744 221.867 593.762 221.867 512Z"
                fill="currentColor"
            />
            <path
                d="M714.114 483.037L670.67 439.592C654.674 423.596 628.739 423.596 612.743 439.592L569.299 483.037C553.303 499.033 553.303 524.967 569.299 540.963L612.743 584.408C628.739 600.404 654.674 600.404 670.67 584.408L714.114 540.963C730.11 524.967 730.11 499.033 714.114 483.037Z"
                fill="#D97348"
            />
        </svg>
    );
}

/** Shared same-origin popover window opened on click from the tray icon or the macOS notch wing. */
export const NativeActivityPopover = observer(function NativeActivityPopover() {
    const root = useRootStore();
    const { activity } = root;
    const bridge = window.desktop?.nativeActivity;
    const enabled = isNativePlacement(notificationPreferences.effectiveIndicator()) && !!bridge?.setPopoverSize;
    const [child, setChild] = useState<Window | null>(null);
    const cardRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!enabled || !bridge?.setPopoverSize) return;
        let disposed = false;
        let ready = false;
        const popup = window.open(POPOVER_URL, POPOVER_NAME, 'popup');
        if (!popup) return;

        const syncTheme = () => {
            if (popup.closed) return;
            popup.document.documentElement.className = document.documentElement.className;
            popup.document.documentElement.style.colorScheme = document.documentElement.style.colorScheme;
        };
        const loaded = () => {
            if (disposed || ready) return;
            ready = true;
            for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style'))
                popup.document.head.append(node.cloneNode(true));
            const style = popup.document.createElement('style');
            style.textContent =
                'html,body{margin:0!important;background:transparent!important;overflow:hidden!important}';
            popup.document.head.append(style);
            syncTheme();
            setChild(popup);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') void bridge.hidePopover?.();
        };
        const onUnload = () => {
            window.setTimeout(() => {
                if (!disposed && popup.closed) setChild(null);
            }, 0);
        };
        popup.addEventListener('load', loaded, { once: true });
        popup.addEventListener('keydown', onKeyDown);
        popup.addEventListener('unload', onUnload);
        if (popup.document?.readyState === 'complete' && popup.location?.href === POPOVER_URL) loaded();

        const theme = new MutationObserver(syncTheme);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

        return () => {
            disposed = true;
            theme.disconnect();
            popup.removeEventListener('load', loaded);
            popup.removeEventListener('keydown', onKeyDown);
            popup.removeEventListener('unload', onUnload);
            void bridge.setPopoverSize?.(null).catch(() => {});
            if (!popup.closed) popup.close();
            setChild(null);
        };
    }, [bridge, enabled]);

    useLayoutEffect(() => {
        if (!child || !bridge?.setPopoverSize || !cardRef.current) return;
        const card = cardRef.current;
        let last = '';
        const report = () => {
            if (child.closed) return;
            const rect = card.getBoundingClientRect();
            const width = Math.ceil(rect.width);
            const height = Math.ceil(rect.height);
            if (width <= 0 || height <= 0) return;
            const key = `${width}x${height}`;
            if (key === last) return;
            last = key;
            void bridge.setPopoverSize?.({ width, height }).catch(() => {});
        };
        report();
        const Observer = (child as Window & typeof globalThis).ResizeObserver ?? ResizeObserver;
        const observer = new Observer(report);
        observer.observe(card);
        return () => observer.disconnect();
    }, [bridge, child]);

    if (!child || child.closed) return null;

    const ready = activity.status === 'ready';
    const working = ready ? activity.total : 0;
    const unread = ready ? activity.unreadTotal : 0;
    const attention = ready ? activity.attentionTotal : 0;
    const drafts = activity.draftTotal;

    return createPortal(
        <div className={styles.viewport}>
            <div ref={cardRef} className={styles.card}>
                <div className={styles.header}>
                    <span className={styles.brand}>
                        <ClowdyGlyph />
                        <Text weight="semibold" variant="sm">
                            Clowdy
                        </Text>
                    </span>
                    <span className={styles.counts}>
                        {drafts > 0 && (
                            <span
                                className={styles.countItem}
                                aria-label={m.desktop_settings_activity_draft_count({ count: drafts })}
                            >
                                <span className={styles.penIcon} aria-hidden="true">
                                    <EditPen />
                                </span>
                                <Text variant="xs" weight="medium">
                                    {drafts}
                                </Text>
                            </span>
                        )}
                        {unread > 0 && (
                            <span
                                className={styles.countItem}
                                aria-label={m.desktop_settings_activity_unread_count({ count: unread })}
                            >
                                <StatusDot tone="warning" className={styles.countDot} />
                                <Text variant="xs" weight="medium">
                                    {unread}
                                </Text>
                            </span>
                        )}
                        {attention > 0 && (
                            <span
                                className={styles.countItem}
                                aria-label={m.desktop_settings_activity_waiting_count({ count: attention })}
                            >
                                <StatusDot tone="accent" className={styles.countDot} />
                                <Text variant="xs" weight="medium">
                                    {attention}
                                </Text>
                            </span>
                        )}
                        {working > 0 && (
                            <span
                                className={styles.countItem}
                                aria-label={m.desktop_settings_activity_agent_count({ count: working })}
                            >
                                <StatusDot tone="success" className={styles.countDot} />
                                <Text variant="xs" weight="medium">
                                    {working}
                                </Text>
                            </span>
                        )}
                        <Button
                            size="xs"
                            variant="ghost"
                            onPress={() => {
                                void bridge?.openApp?.();
                            }}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </span>
                </div>
                <PopoverScroll maxHeight="22rem">
                    <ActivityMenuBody
                        onSelect={() => {
                            void bridge?.openApp?.();
                        }}
                    />
                </PopoverScroll>
            </div>
        </div>,
        child.document.body
    );
});
