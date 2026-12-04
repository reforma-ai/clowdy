import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import styles from './FloatingSideChats.module.css';
import { SideChatsView } from './SideChatsView';
import { sideChatsOf } from './sideChatsStore';

import type { PointerEvent } from 'react';

type Edge = 'top' | 'left' | 'corner';

export function FloatingSideChats() {
    const root = useRootStore();
    const drag = useRef<{ edge: Edge; x: number; y: number; width: number; height: number } | null>(null);
    const windowRef = useRef<HTMLDivElement>(null);
    const [retainedProject, setRetainedProject] = useState<string | null>(null);
    const projectId = root.selectedProjectId;
    const store = projectId ? sideChatsOf(projectId) : undefined;
    const open = root.showsProjectScreen && !!store && !store.docked && store.visible;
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
            if (!(target instanceof Element)) return;
            if (
                windowRef.current?.contains(target) ||
                target.closest('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            if (target.closest('#side-chats-toggle')) return;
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
                document.querySelector('[data-modal-clickout-layer], [data-modal-overlay]')
            )
                return;
            event.preventDefault();
            event.stopPropagation();
            store.toggle();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
        };
    }, [open, store]);
    useEffect(() => {
        if (!open || !store) return;
        return window.desktop?.browser?.onPagePointer?.(() => {
            if (store.visible && !store.docked) store.toggle();
        });
    }, [open, store]);
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const closing =
        !open && !reducedMotion && root.showsProjectScreen && !store?.docked && retainedProject === projectId;
    if ((!open && !closing) || !store || !projectId) return null;
    const ui = root.ui.forProject(projectId);
    const start = (edge: Edge) => (event: PointerEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const bounds = windowRef.current?.getBoundingClientRect();
        drag.current = {
            edge,
            x: event.clientX,
            y: event.clientY,
            width: bounds?.width ?? store.width,
            height: bounds?.height ?? store.height,
        };
    };
    const move = (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current) return;
        store.resize(
            current.width + (current.edge === 'top' ? 0 : current.x - event.clientX),
            current.height + (current.edge === 'left' ? 0 : current.y - event.clientY)
        );
    };
    const end = () => {
        drag.current = null;
    };
    return (
        <div
            ref={windowRef}
            data-browser-overlay
            className={styles.window}
            data-closing={closing || undefined}
            aria-hidden={closing || undefined}
            inert={closing}
            style={{ width: store.width, height: store.height }}
        >
            <SideChatsView
                docked={false}
                onDock={() => {
                    store.rememberPanelTab(ui.sidePanelTab);
                    store.setDocked(true);
                    ui.openSidePanelTab('sideChats');
                }}
                onClose={() => store.toggle()}
            />
            <div
                className={styles.top}
                role="separator"
                aria-label="Resize Ask vertically"
                aria-orientation="horizontal"
                aria-valuenow={store.height}
                aria-valuemin={360}
                tabIndex={0}
                onKeyDown={event => {
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    const bounds = windowRef.current?.getBoundingClientRect();
                    store.resize(
                        bounds?.width ?? store.width,
                        (bounds?.height ?? store.height) + (event.key === 'ArrowUp' ? 20 : -20)
                    );
                }}
                onPointerDown={start('top')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
            />
            <div
                className={styles.left}
                role="separator"
                aria-label="Resize Ask horizontally"
                aria-orientation="vertical"
                aria-valuenow={store.width}
                aria-valuemin={360}
                tabIndex={0}
                onKeyDown={event => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.preventDefault();
                    const bounds = windowRef.current?.getBoundingClientRect();
                    store.resize(
                        (bounds?.width ?? store.width) + (event.key === 'ArrowLeft' ? 20 : -20),
                        bounds?.height ?? store.height
                    );
                }}
                onPointerDown={start('left')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
            />
            <div
                className={styles.corner}
                onPointerDown={start('corner')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
            />
        </div>
    );
}
