import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { Close, Expand, Pause, Play } from '@clowdy/icons/12';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import { useSidePanel } from '../sidePanel/useSidePanel';
import styles from './BrowserPreview.module.css';
import { watchBrowserBounds } from './browserBounds';

import type { DesktopBridge } from '../../../shared/bridge';
import type { BrowserState, BrowserTabState } from '../../../shared/browser';

type BrowserBridge = NonNullable<DesktopBridge['browser']>;
type Control = NonNullable<BrowserTabState['control']>;

/** The page in the preview: small, 16 by 10, as a page of the panel usually is. */
export const PREVIEW_WIDTH = 144;
export const PREVIEW_HEIGHT = 90;

/** The app's own find bar opens in the corner the preview takes: where they meet, the page is hidden as it is under a menu. */
const PREVIEW_OVERLAYS = '[role="search"]';

const STATUS: Record<Control['phase'], string> = {
    active: 'Agent is working',
    paused: 'Paused',
    handed_off: 'Handed off to you',
    isolated: 'Tab is isolated',
};

/**
 * The page an agent controls, kept on screen while the browser panel is not: a small live copy of the selected tab in the window's corner, for the project on show only. The
 * page is the tab's own native view, drawn scaled down at the size it had in the panel (`preview` bounds), so the agent's guards see a page that is on screen, and nothing runs
 * where the person cannot see it. Expand opens the panel on the same tab, without loading it again; closing the panel brings the preview back. Hiding it pauses the agent first.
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
    // One for each project: what was hidden in one is not hidden in another.
    return <PreviewWatcher key={projectId} bridge={bridge} projectId={projectId} />;
}

function PreviewWatcher({ bridge, projectId }: { bridge: BrowserBridge; projectId: string }) {
    const root = useRootStore();
    const [state, setState] = useState<BrowserState | null>(null);
    // The tab the person hid the preview of. It stays hidden while the agent is stopped there, and comes back when it works again.
    const [hidden, setHidden] = useState<string | null>(null);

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
    if (!selected || !control || selected.error) return null;
    if (hidden === selected.id && control.phase !== 'active') return null;

    return (
        <PreviewCard
            bridge={bridge}
            tab={selected}
            control={control}
            onExpand={() => root.ui.forProject(projectId).openSidePanelTab('browser')}
            onHide={next => {
                if (next) setState(next);
                setHidden(selected.id);
            }}
        />
    );
}

function PreviewCard({
    bridge,
    tab,
    control,
    onExpand,
    onHide,
}: {
    bridge: BrowserBridge;
    tab: BrowserTabState;
    control: Control;
    onExpand: () => void;
    /** Hides the preview of this tab, with the state the pause answered with, if one was needed. */
    onHide: (state: BrowserState | null) => void;
}) {
    const host = useRef<HTMLDivElement>(null);
    const [hiding, setHiding] = useState(false);
    const send = (command: Parameters<BrowserBridge['command']>[0]) =>
        bridge.command(command).catch(() => {
            toast.error({ message: 'Couldn’t update the browser' });
            return null;
        });

    useEffect(() => {
        const element = host.current;
        if (!element) return;
        // Anything over the page (a menu, a dialog, a toast, the find bar) hides it: a preview has no picture to hold its place.
        const stop = watchBrowserBounds(
            element,
            bounds =>
                void bridge
                    .command(bounds ? { type: 'bounds', bounds, preview: true } : { type: 'bounds', bounds: null })
                    .catch(console.error),
            { overlays: PREVIEW_OVERLAYS }
        );
        return () => {
            stop();
            void bridge.command({ type: 'bounds', bounds: null }).catch(console.error);
        };
    }, [bridge]);

    const hide = async () => {
        if (control.phase !== 'active') {
            onHide(null);
            return;
        }
        // The agent never goes on behind a preview that is gone: it is paused first, and the preview stays when the pause did not take.
        setHiding(true);
        const next = await send({ type: 'agentPause' });
        setHiding(false);
        const phase = next?.tabs.find(item => item.id === tab.id)?.control?.phase;
        if (next && phase !== 'active') onHide(next);
        else if (next) toast.error({ message: 'Couldn’t pause the agent' });
    };

    const status = STATUS[control.phase];
    return (
        <section className={styles.card} aria-label="Browser preview" data-browser-preview="">
            <div ref={host} className={styles.page} style={{ width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }} />
            <div className={styles.bar} style={{ width: PREVIEW_WIDTH }}>
                <Button
                    variant="transparent"
                    color="secondary"
                    size="xs"
                    truncate
                    className={styles.status}
                    aria-label={`${status}. Show in the browser panel`}
                    onPress={onExpand}
                >
                    <span role="status" aria-live="polite">
                        {status}
                    </span>
                </Button>
                {(control.phase === 'active' || control.phase === 'paused') && (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        aria-label={control.phase === 'active' ? 'Pause' : 'Resume'}
                        tooltip={control.phase === 'active' ? 'Pause' : 'Resume'}
                        tooltipPlacement="bottom"
                        onPress={() => void send({ type: control.phase === 'active' ? 'agentPause' : 'agentResume' })}
                    >
                        {control.phase === 'active' ? <Pause /> : <Play />}
                    </Button>
                )}
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    aria-label="Show in the browser panel"
                    tooltip="Show in the browser panel"
                    tooltipPlacement="bottom"
                    onPress={onExpand}
                >
                    <Expand />
                </Button>
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    aria-label={control.phase === 'active' ? 'Pause and hide' : 'Hide'}
                    tooltip={control.phase === 'active' ? 'Pause and hide' : 'Hide'}
                    tooltipPlacement="bottom"
                    isDisabled={hiding}
                    onPress={() => void hide()}
                >
                    <Close />
                </Button>
            </div>
        </section>
    );
}
