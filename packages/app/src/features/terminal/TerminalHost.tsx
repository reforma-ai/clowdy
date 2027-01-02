import { cn } from '@clowdy/lib';
import { useEffect, useRef } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import styles from './TerminalHost.module.css';
import { TerminalView } from './TerminalView';

import '@xterm/xterm/css/xterm.css';

import type { TerminalSession } from './TerminalsStore';

/**
 * The box a session's terminal is drawn in. The xterm lives in the session's view and only moves between hosts, so what was on the screen and the scrollback are there when
 * the host comes back; the view is made on first use and opens the session's stream. The box fills its parent, which has a height of its own. `onGone` is told when the
 * daemon takes the shell away.
 */
export function TerminalHost({
    session,
    onGone,
    openLinkInPanel,
    className,
}: {
    session: TerminalSession;
    onGone: () => void;
    openLinkInPanel?: (uri: string) => boolean;
    className?: string;
}) {
    const transport = usePlaceTransport();
    const hostRef = useRef<HTMLDivElement>(null);
    // The latest one, so a caller that makes a new function each time does not make the view start over.
    const gone = useRef(onGone);
    const openLink = useRef(openLinkInPanel);

    gone.current = onGone;
    openLink.current = openLinkInPanel;

    useEffect(() => {
        const host = hostRef.current;

        if (!host) return;

        const view =
            session.view instanceof TerminalView
                ? session.view
                : new TerminalView(session, { transport, allowLinks: true, onGone: () => gone.current() });

        session.view = view;
        if (openLink.current) view.setOpenLinkInPanel(uri => openLink.current?.(uri) ?? false);
        view.mount(host);

        // Fitting xterm changes its dimensions. Defer that write out of ResizeObserver delivery so
        // its own layout does not cause a ResizeObserver loop error.
        let fitFrame: number | undefined;
        const resize = new ResizeObserver(() => {
            if (fitFrame !== undefined) return;
            fitFrame = requestAnimationFrame(() => {
                fitFrame = undefined;
                view.fit();
            });
        });
        // The xterm paints its own colors: the theme is a class on <html>.
        const theme = new MutationObserver(() => view.syncTheme());

        resize.observe(host);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

        return () => {
            resize.disconnect();
            if (fitFrame !== undefined) cancelAnimationFrame(fitFrame);
            theme.disconnect();
            view.unmount();
        };
    }, [session, transport]);

    return <div ref={hostRef} className={cn(styles.host, className)} data-terminal="" />;
}
