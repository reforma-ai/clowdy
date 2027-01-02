import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Expand } from '@clowdy/icons/12';
import { Minus } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useRootStore } from '../../stores';
import { useSidePanel } from '../sidePanel/useSidePanel';
import styles from './BrowserPreview.module.css';
import { BrowserWorkingChip } from './BrowserWorkingChip';
import { watchBrowserBounds } from './browserBounds';
import { dockedStageAspectRatio, PREVIEW_HEIGHT, PREVIEW_WIDTH, previewFrame } from './browserPreviewRoute';

import type { DesktopBridge } from '../../bridge/bridge';
import type { BrowserBounds, BrowserCommand, BrowserState, BrowserTabState } from '../../bridge/browser';

type BrowserBridge = NonNullable<DesktopBridge['browser']>;
type Control = NonNullable<BrowserTabState['control']>;

export { PREVIEW_HEIGHT, PREVIEW_WIDTH };

/** The app's own find bar opens in the corner the preview takes: where they meet, the page is hidden as it is under a menu. */
const PREVIEW_OVERLAYS = '[role="search"]';

const STATUS: Record<Exclude<Control['phase'], 'active'>, { label: string; detail: string }> = {
    paused: {
        get label() {
            return m.desktop_connections_paused();
        },
        get detail() {
            return m.desktop_connections_the_agent_is_paused();
        },
    },
    handed_off: {
        get label() {
            return m.desktop_connections_your_turn();
        },
        get detail() {
            return m.desktop_connections_the_agent_handed_the_tab_to_you();
        },
    },
    isolated: {
        get label() {
            return m.desktop_connections_isolated();
        },
        get detail() {
            return m.desktop_connections_the_tab_is_isolated();
        },
    },
};

/**
 * The native view of the agent's tab stays on screen when the panel shows another tab or closes. It keeps the panel's page size and is drawn scaled down into the preview.
 * While the full panel shows the agent's tab, the hidden preview still reports its bounds so the native view can move there as soon as the person selects another tab.
 * Expand returns the same page to the panel. A minimized or obstructed preview clears its bounds, and the visibility guard still applies.
 */
export function BrowserPreview() {
    const root = useRootStore();
    const panel = useSidePanel();
    const bridge = window.desktop?.browser;
    const project = root.selectedProject;
    const projectId = project && root.hasActivePlace ? (root.selectedProjectId ?? null) : null;
    const browserOpen = panel.open && panel.tab === 'browser';
    const watching =
        !!bridge?.compactPreview &&
        // A narrow window has no free corner: the card would lie over the message box.
        !root.ui.compact &&
        root.ui.hasPanelTab('browser') &&
        root.showsProjectScreen &&
        !!projectId &&
        (!browserOpen || !!bridge.independentPreview);

    if (!bridge || !projectId || !watching) return null;
    return <PreviewWatcher key={projectId} bridge={bridge} projectId={projectId} browserOpen={browserOpen} />;
}

function PreviewWatcher({
    bridge,
    projectId,
    browserOpen,
}: {
    bridge: BrowserBridge;
    projectId: string;
    browserOpen: boolean;
}) {
    const root = useRootStore();
    const [state, setState] = useState<BrowserState | null>(null);
    // Keep the floating preview minimized through phase updates. Opening the browser panel resets it.
    const [hidden, setHidden] = useState<string | null>(null);
    const [dock, setDock] = useState<Element | null>(null);

    useEffect(() => {
        const findDock = () => setDock(document.querySelector('[data-browser-preview-dock]'));
        findDock();
        const observer = new MutationObserver(findDock);
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        let active = true;
        let receivedState = false;
        const off = bridge.onState(next => {
            receivedState = true;
            if (active) setState(next);
        });
        void bridge
            .command({ type: 'state' })
            .then(next => {
                if (active && !receivedState) setState(next);
            })
            .catch(() => undefined);
        return () => {
            active = false;
            off();
        };
    }, [bridge]);

    const selected = state?.tabs.find(tab => tab.id === state.selectedId);
    const selectedId = selected?.id;
    useEffect(() => {
        if (browserOpen && selectedId) setHidden(hidden => (hidden === selectedId ? null : hidden));
    }, [browserOpen, selectedId]);

    const tab =
        selected?.control &&
        !selected.error &&
        !(selected.control.phase === 'isolated' && selected.control.isolation === 'cleanup')
            ? selected
            : state?.tabs.find(tab => tab.control?.phase === 'active' && !tab.error);
    if (!tab?.control || (!dock && hidden === tab.id)) return null;

    const expand = () => {
        if (tab.id !== state?.selectedId) void bridge.command({ type: 'select', id: tab.id }).catch(console.error);
        root.ui.forProject(projectId).openSidePanelTab('browser');
    };

    const card = (
        <PreviewCard
            bridge={bridge}
            tab={tab}
            control={tab.control}
            onExpand={expand}
            docked={!!dock}
            browserOpen={browserOpen}
            standby={browserOpen && tab.id === state?.selectedId}
            onMinimize={dock ? undefined : () => setHidden(tab.id)}
        />
    );
    return dock ? createPortal(card, dock) : card;
}

function PreviewCard({
    bridge,
    tab,
    control,
    onExpand,
    onMinimize,
    docked,
    browserOpen,
    standby,
}: {
    bridge: BrowserBridge;
    tab: BrowserTabState;
    control: Control;
    onExpand: () => void;
    onMinimize?: () => void;
    docked: boolean;
    browserOpen: boolean;
    standby: boolean;
}) {
    const host = useRef<HTMLDivElement>(null);
    const tabId = tab.id;

    useEffect(() => {
        const element = host.current;
        if (!element) return;
        // Anything over the page (a menu, a dialog, a toast, the find bar) hides it: a preview has no picture to hold its place.
        const send = (bounds: BrowserBounds | null) => {
            const command: BrowserCommand = bridge.independentPreview
                ? bounds
                    ? {
                          type: 'previewBounds',
                          bounds,
                          tabId,
                          ...(browserOpen && { whenUnselected: true }),
                          ...(docked && { fillWidth: true }),
                      }
                    : { type: 'previewBounds', bounds: null }
                : bounds
                  ? {
                        type: 'bounds',
                        bounds,
                        preview: true,
                        previewTabId: tabId,
                        ...(docked && { previewFillWidth: true }),
                    }
                  : { type: 'bounds', bounds: null };
            void bridge.command(command).catch(console.error);
        };
        const stop = watchBrowserBounds(element, send, {
            overlays: PREVIEW_OVERLAYS,
            requireFullyVisible: true,
            layoutAnchor: browserOpen ? (document.querySelector('[data-side-panel]') ?? undefined) : undefined,
        });
        return () => {
            stop();
            send(null);
        };
    }, [bridge, docked, tabId, browserOpen]);

    const phase = control.phase;
    const status = phase === 'active' ? undefined : STATUS[phase];
    const statusTipPlacement = docked ? 'top' : 'left';
    const expandLabel = docked
        ? m.desktop_connections_expand_preview()
        : m.desktop_connections_show_in_the_browser_panel();
    const actionTipPlacement = docked ? 'top' : 'bottom';
    const frame = previewFrame(tab.viewport);
    const landscape = frame.width >= frame.height;
    // Landscape previews span the floating card, including when the controls make it wider.
    const stageStyle = docked
        ? { aspectRatio: String(dockedStageAspectRatio(tab.viewport)) }
        : landscape
          ? { alignSelf: 'stretch', minWidth: PREVIEW_WIDTH, aspectRatio: `${frame.width} / ${frame.height}` }
          : { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT };
    const pageStyle =
        docked && tab.viewport
            ? {
                  height: '100%',
                  maxWidth: '100%',
                  maxHeight: tab.viewport.height,
                  aspectRatio: `${tab.viewport.width} / ${tab.viewport.height}`,
              }
            : docked || landscape
              ? { width: '100%', height: '100%' }
              : frame;
    const stage = (
        <div className={styles.stage} style={stageStyle}>
            <div ref={host} className={styles.page} style={pageStyle} />
        </div>
    );
    return (
        <section
            className={styles.card}
            aria-label={m.desktop_connections_browser_preview()}
            data-browser-preview=""
            data-docked={docked || undefined}
            data-beside-browser={browserOpen || undefined}
            data-standby={standby || undefined}
            aria-hidden={standby || undefined}
        >
            {!docked && stage}
            <div className={styles.bar}>
                <div className={styles.heading}>
                    {docked && (
                        <Text variant="xs" weight="medium" className={styles.title}>
                            {m.desktop_browser()}
                        </Text>
                    )}
                    {status ? (
                        <Chip
                            tone={phase === 'isolated' ? 'neutral' : 'warning'}
                            tooltip={m.desktop_connections__v0_show_in_the_browser_panel({ v0: status.detail })}
                            tooltipPlacement={statusTipPlacement}
                            onPress={onExpand}
                        >
                            <span role="status" aria-live="polite">
                                {status.label}
                            </span>
                        </Chip>
                    ) : (
                        <BrowserWorkingChip onPress={onExpand} tooltipPlacement={statusTipPlacement} />
                    )}
                </div>
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    aria-label={expandLabel}
                    tooltip={expandLabel}
                    tooltipPlacement={actionTipPlacement}
                    onPress={onExpand}
                >
                    <Expand />
                </Button>
                {onMinimize && (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        aria-label={m.desktop_connections_minimize_preview()}
                        tooltip={m.desktop_connections_minimize_preview()}
                        tooltipPlacement="bottom"
                        onPress={onMinimize}
                    >
                        <Minus />
                    </Button>
                )}
            </div>
            {docked && stage}
        </section>
    );
}
