import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';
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

/** A word that fits beside the buttons under a 144 px page, and the sentence that its tooltip and screen readers give. */
const STATUS: Record<Control['phase'], { label: string; detail: string }> = {
    active: { label: 'Working', detail: 'The agent is working in this tab' },
    paused: { label: 'Paused', detail: 'The agent is paused' },
    handed_off: { label: 'Your turn', detail: 'The agent handed the tab to you' },
    isolated: { label: 'Isolated', detail: 'The tab is isolated' },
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
    const control = selected?.control;
    const expand = () => root.ui.forProject(projectId).openSidePanelTab('browser');
    if (!selected || !control || selected.error || (control.phase === 'isolated' && control.isolation === 'cleanup'))
        return null;
    if (hidden === selected.id) return null;

    const card = (
        <PreviewCard
            bridge={bridge}
            tab={selected}
            control={control}
            onExpand={expand}
            docked={!!dock}
            onHide={() => setHidden(selected.id)}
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
                            ? { type: 'bounds', bounds, preview: true, ...(docked && { previewFillWidth: true }) }
                            : { type: 'bounds', bounds: null }
                    )
                    .catch(console.error),
            { overlays: PREVIEW_OVERLAYS, requireFullyVisible: true }
        );
        return () => {
            stop();
            void bridge.command({ type: 'bounds', bounds: null }).catch(console.error);
        };
    }, [bridge, docked]);

    const phase = control.phase;
    const status = STATUS[phase];
    const statusTip = `${status.detail}. Show in the browser panel`;
    const expandLabel = docked ? 'Expand preview' : 'Show in the browser panel';
    const collapseLabel = docked ? 'Collapse preview' : 'Minimize preview';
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
            aria-label="Browser preview"
            data-browser-preview=""
            data-docked={docked || undefined}
        >
            {!docked && stage}
            <div className={styles.bar} style={docked ? undefined : { width: PREVIEW_WIDTH }}>
                {docked ? (
                    <div className={styles.heading}>
                        <Text variant="xs" weight="medium" className={styles.title}>
                            Browser
                        </Text>
                        {phase === 'active' ? (
                            <BrowserWorkingChip onPress={onExpand} />
                        ) : (
                            <Chip
                                tone={phase === 'isolated' ? 'neutral' : 'warning'}
                                tooltip={statusTip}
                                tooltipPlacement="top"
                                onPress={onExpand}
                            >
                                <span role="status" aria-live="polite">
                                    {status.label}
                                </span>
                            </Chip>
                        )}
                    </div>
                ) : (
                    <Button
                        variant="transparent"
                        color="secondary"
                        size="xs"
                        truncate
                        className={styles.status}
                        aria-label={statusTip}
                        tooltip={statusTip}
                        tooltipPlacement="bottom"
                        onPress={onExpand}
                    >
                        <span className={styles.dot} data-phase={phase} aria-hidden="true" />
                        <span role="status" aria-live="polite">
                            {status.label}
                        </span>
                    </Button>
                )}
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
