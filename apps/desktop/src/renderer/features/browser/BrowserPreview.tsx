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

import type { DesktopBridge } from '../../../shared/bridge';
import type { BrowserState, BrowserTabState } from '../../../shared/browser';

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
 * The page an agent controls, kept on screen while the browser panel is not: a small live copy of the selected tab in the window's corner, for the project on show only. The
 * page is the tab's own native view, drawn scaled down at the size it had in the panel (`preview` bounds), so the agent's guards see a page that is on screen, and nothing runs
 * where the person cannot see it. Expand opens the panel on the same tab, without loading it again; closing the panel brings the preview back. Minimizing only hides the UI and clears native bounds: the existing visibility guard refuses agent actions while hidden.

 */
export function BrowserPreview() {
    const root = useRootStore();
    const panel = useSidePanel();
    const bridge = window.desktop?.browser;
    const project = root.selectedProject;
    const projectId = project && !project.backendOnly ? root.selectedProjectId : null;
    const watching =
        !!bridge?.compactPreview &&
        root.browserSettings.enabled &&
        root.showsProjectScreen &&
        !!projectId &&
        !(panel.open && panel.tab === 'browser');

    if (!bridge || !projectId || !watching) return null;
    return <PreviewWatcher key={projectId} bridge={bridge} projectId={projectId} />;
}

function PreviewWatcher({ bridge, projectId }: { bridge: BrowserBridge; projectId: string }) {
    const root = useRootStore();
    const [state, setState] = useState<BrowserState | null>(null);
    // Keep this tab hidden through phase updates; opening the browser panel restores access to the same tab.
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
    const tab =
        selected?.control &&
        !selected.error &&
        !(selected.control.phase === 'isolated' && selected.control.isolation === 'cleanup')
            ? selected
            : state?.tabs.find(tab => tab.control?.phase === 'active' && !tab.error);
    if (!tab?.control || hidden === tab.id) return null;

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
            onHide={() => setHidden(tab.id)}
        />
    );
    return dock ? createPortal(card, dock) : card;
}

function PreviewCard({
    bridge,
    tab,
    control,
    onExpand,
    onHide,
    docked,
}: {
    bridge: BrowserBridge;
    tab: BrowserTabState;
    control: Control;
    onExpand: () => void;
    onHide: () => void;
    docked: boolean;
}) {
    const host = useRef<HTMLDivElement>(null);
    const tabId = tab.id;

    useEffect(() => {
        const element = host.current;
        if (!element) return;
        // Anything over the page (a menu, a dialog, a toast, the find bar) hides it: a preview has no picture to hold its place.
        const stop = watchBrowserBounds(
            element,
            bounds =>
                void bridge
                    .command(
                        bounds
                            ? {
                                  type: 'bounds',
                                  bounds,
                                  preview: true,
                                  previewTabId: tabId,
                                  ...(docked && { previewFillWidth: true }),
                              }
                            : { type: 'bounds', bounds: null }
                    )
                    .catch(console.error),
            { overlays: PREVIEW_OVERLAYS, requireFullyVisible: true }
        );
        return () => {
            stop();
            void bridge.command({ type: 'bounds', bounds: null }).catch(console.error);
        };
    }, [bridge, docked, tabId]);

    const phase = control.phase;
    const status = phase === 'active' ? undefined : STATUS[phase];
    const statusTipPlacement = docked ? 'top' : 'left';
    const expandLabel = docked
        ? m.desktop_connections_expand_preview()
        : m.desktop_connections_show_in_the_browser_panel();
    const collapseLabel = docked ? m.desktop_connections_collapse_preview() : m.desktop_connections_minimize_preview();
    const actionTipPlacement = docked ? 'top' : 'bottom';
    // Floating keeps the page's shape inside 144x90; docked stretches across the Info panel width without card borders.
    const frame = previewFrame(tab.viewport);
    const stageStyle = docked
        ? { aspectRatio: String(dockedStageAspectRatio(tab.viewport)) }
        : { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT };
    const pageStyle = docked
        ? tab.viewport
            ? {
                  height: '100%',
                  maxWidth: '100%',
                  maxHeight: tab.viewport.height,
                  aspectRatio: `${tab.viewport.width} / ${tab.viewport.height}`,
              }
            : { width: '100%', height: '100%' }
        : { width: frame.width, height: frame.height };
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
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    aria-label={collapseLabel}
                    tooltip={collapseLabel}
                    tooltipPlacement={actionTipPlacement}
                    onPress={onHide}
                >
                    <Minus />
                </Button>
            </div>
            {docked && stage}
        </section>
    );
}
