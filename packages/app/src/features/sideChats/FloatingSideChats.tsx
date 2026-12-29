import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { UNSAFE_PortalProvider } from 'react-aria/PortalProvider';
import { createPortal } from 'react-dom';

import { useRootStore } from '../../stores';
import { ActivePlaceProvider } from '../sidePanel/ActivePlaceProvider';
import { panelPlaceTarget, panelTabBeforeAsk } from '../sidePanel/infoSelection';
import styles from './FloatingSideChats.module.css';
import { SideChatsView } from './SideChatsView';
import { sideChatsOf } from './sideChatsStore';
import { useNativeAskOverlay } from './useNativeAskOverlay';

import type { CSSProperties, PointerEvent } from 'react';

type Edge = 'top' | 'left' | 'corner';

export const FloatingSideChats = observer(function FloatingSideChats() {
    const root = useRootStore();
    const drag = useRef<{
        edge: Edge;
        x: number;
        y: number;
        width: number;
        height: number;
        pointerId: number;
        zoom: number | null;
        deferred: boolean;
    } | null>(null);
    const windowRef = useRef<HTMLDivElement>(null);
    const [retainedProject, setRetainedProject] = useState<string | null>(null);
    const projectId = root.hasActivePlace ? root.selectedProjectId : null;
    const store = projectId ? sideChatsOf(projectId) : undefined;
    const open = root.showsProjectScreen && !!store && !store.docked && store.visible;
    const projectUi = projectId ? root.ui.forProject(projectId) : undefined;
    const native = !!(open && projectUi?.sidePanelOpen && projectUi.sidePanelTab === 'browser');
    const anchor = useRef<HTMLDivElement>(null);
    const child = useNativeAskOverlay(native, anchor, store?.width ?? 0, store?.height ?? 0, () => {
        if (!store?.visible || store.docked) return;
        store.toggle();
        toast.error({ message: m.desktop_conversation_couldn_t_open_ask() });
    });
    useEffect(() => {
        if (open && projectId) {
            setRetainedProject(projectId);
            return;
        }
        if (!retainedProject) return;
        const timer = window.setTimeout(() => setRetainedProject(null), 160);
        return () => window.clearTimeout(timer);
    }, [open, projectId, retainedProject]);
    useEffect(() => {
        if (!open || !store) return;
        const onPointerDown = (event: globalThis.PointerEvent) => {
            const target = event.target;
            if (!target || typeof (target as Element).closest !== 'function') return;
            const element = target as Element;
            if (
                windowRef.current?.contains(element) ||
                element.closest('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            if (element.closest('#side-chats-toggle')) return;
            if (
                document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]') ||
                child?.document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            store.toggle();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                event.key !== 'Escape' ||
                event.defaultPrevented ||
                event.isComposing ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                event.shiftKey ||
                document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]') ||
                child?.document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            event.preventDefault();
            event.stopPropagation();
            store.toggle();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        child?.document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        child?.document.addEventListener('keydown', onKeyDown, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            child?.document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            child?.document.removeEventListener('keydown', onKeyDown, true);
        };
    }, [open, store, child]);
    useEffect(() => {
        if (!open || !store) return;
        return window.desktop?.browser?.onPagePointer?.(() => {
            // The browser view is a separate native surface, so its click does not reach the child window's popover.
            const childPopover = child?.document.querySelector('[data-modal-clickout-layer]');
            if (child && childPopover) {
                childPopover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                return;
            }
            if (
                document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]') ||
                child?.document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            if (store.visible && !store.docked) store.toggle();
        });
    }, [open, store, child]);
    useEffect(() => {
        const onResize = () => {
            const current = drag.current;
            if (!current || current.zoom === null) return;
            const cursor = window.desktop?.askOverlay?.cursorPosition?.();
            if (!cursor || cursor.zoom !== current.zoom) drag.current = null;
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const closing =
        !open && !reducedMotion && root.showsProjectScreen && !store?.docked && retainedProject === projectId;
    if ((!open && !closing) || !store || !projectId) return null;
    const ui = root.ui.forProject(projectId);
    // Geometry is measured once when opening: the invisible anchor must not animate.
    const anchorStyle: CSSProperties = {
        width: store.width,
        height: store.height,
        visibility: 'hidden',
        transform: 'none',
        transition: 'none',
    };
    const start = (edge: Edge) => (event: PointerEvent<HTMLDivElement>) => {
        const native = !!child;
        const cursor = native ? window.desktop?.askOverlay?.cursorPosition?.() : undefined;
        if (native && !cursor) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const width = windowRef.current?.offsetWidth || store.width;
        const height = windowRef.current?.offsetHeight || store.height;
        const deferred = native && event.pointerType !== 'mouse';
        drag.current = {
            edge,
            x: deferred ? event.screenX : (cursor?.x ?? event.screenX),
            y: deferred ? event.screenY : (cursor?.y ?? event.screenY),
            deferred,
            pointerId: event.pointerId,
            zoom: cursor?.zoom ?? null,
            width: edge === 'top' ? store.width : width,
            height: edge === 'left' ? store.height : height,
        };
    };
    const move = (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId) return;
        const cursor = current.zoom === null ? undefined : window.desktop?.askOverlay?.cursorPosition?.();
        if (current.zoom !== null && (!cursor || cursor.zoom !== current.zoom)) {
            drag.current = null;
            return;
        }
        if (current.deferred) return;
        const zoom = current.zoom ?? 1;
        store.resize(
            current.width + (current.edge === 'top' ? 0 : (current.x - (cursor?.x ?? event.screenX)) / zoom),
            current.height + (current.edge === 'left' ? 0 : (current.y - (cursor?.y ?? event.screenY)) / zoom)
        );
    };
    const end = (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId) return;
        drag.current = null;
        if (!current.deferred || event.type !== 'pointerup') return;
        const cursor = window.desktop?.askOverlay?.cursorPosition?.();
        if (!cursor || cursor.zoom !== current.zoom) return;
        store.resize(
            current.width + (current.edge === 'top' ? 0 : (current.x - event.screenX) / cursor.zoom),
            current.height + (current.edge === 'left' ? 0 : (current.y - event.screenY) / cursor.zoom)
        );
    };
    const content = (
        <div
            ref={windowRef}
            data-browser-overlay
            data-native-ask={child ? true : undefined}
            className={styles.window}
            data-closing={closing || undefined}
            aria-hidden={closing || undefined}
            inert={closing}
            style={{ width: store.width, height: store.height }}
        >
            <ActivePlaceProvider showUnavailable>
                <SideChatsView
                    docked={false}
                    onDock={() => {
                        const { activeProject } = panelPlaceTarget(root, root.projectState(projectId), ui);
                        store.rememberPanelTab(panelTabBeforeAsk(root.ui, activeProject, ui));
                        store.setDocked(true);
                        ui.openSidePanelTab('sideChats');
                    }}
                    onClose={() => store.toggle()}
                />
            </ActivePlaceProvider>
            <div
                className={styles.top}
                role="separator"
                aria-label={m.desktop_conversation_resize_ask_vertically()}
                aria-orientation="horizontal"
                aria-valuenow={store.height}
                aria-valuemin={360}
                tabIndex={0}
                onKeyDown={event => {
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    const height = windowRef.current?.offsetHeight || store.height;
                    store.resize(store.width, height + (event.key === 'ArrowUp' ? 20 : -20));
                }}
                onPointerDown={start('top')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                onLostPointerCapture={end}
            />
            <div
                className={styles.left}
                role="separator"
                aria-label={m.desktop_conversation_resize_ask_horizontally()}
                aria-orientation="vertical"
                aria-valuenow={store.width}
                aria-valuemin={360}
                tabIndex={0}
                onKeyDown={event => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.preventDefault();
                    const width = windowRef.current?.offsetWidth || store.width;
                    store.resize(width + (event.key === 'ArrowLeft' ? 20 : -20), store.height);
                }}
                onPointerDown={start('left')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                onLostPointerCapture={end}
            />
            <div
                className={styles.corner}
                onPointerDown={start('corner')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                onLostPointerCapture={end}
            />
        </div>
    );
    if (!child)
        return (
            <>
                <div ref={anchor} className={styles.window} style={anchorStyle} />
                {content}
            </>
        );
    return (
        <>
            <div ref={anchor} data-native-overlay className={styles.window} style={anchorStyle} />
            {createPortal(
                <UNSAFE_PortalProvider getContainer={() => child.document.body}>{content}</UNSAFE_PortalProvider>,
                child.document.body
            )}
        </>
    );
});
