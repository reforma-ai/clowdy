import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { AnnotationComposerCard, AnnotationFooterCard, AnnotationPreviewCard } from './AnnotationComposerCard';

import type { AnnotationSurfaceAction, AnnotationSurfaceModel } from '../../../shared/annotationSurface';
import type { BrowserBounds } from '../../../shared/browser';

export function AnnotationSurface({
    model,
    width,
    height,
    hidden,
    onAction,
}: {
    model: Omit<AnnotationSurfaceModel, 'id'>;
    width: number;
    height: number;
    hidden: boolean;
    onAction: (action: AnnotationSurfaceAction) => void;
}) {
    const id = useRef(crypto.randomUUID()).current;
    const anchor = useRef<HTMLDivElement>(null);
    const bridge = window.desktop?.annotationSurface;
    const [failed, setFailed] = useState(false);
    const current = useRef({ model, hidden, onAction });
    current.current = { model, hidden, onAction };
    const last = useRef('');
    const alive = useRef(true);
    const serial = useRef<Promise<unknown>>(Promise.resolve());
    const send = () => {
        if (!bridge || failed || !alive.current || !anchor.current) return;
        const rect = anchor.current.getBoundingClientRect();
        const x = Math.max(0, Math.floor(rect.left)),
            y = Math.max(0, Math.floor(rect.top));
        const right = Math.min(window.innerWidth, Math.ceil(rect.right)),
            bottom = Math.min(window.innerHeight, Math.ceil(rect.bottom));
        const bounds: BrowserBounds | null =
            !current.current.hidden && right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
        const value = { ...current.current.model, dark: document.documentElement.classList.contains('dark'), id };
        const key = JSON.stringify([value, bounds]);
        if (key === last.current) return;
        last.current = key;
        serial.current = serial.current
            .catch(() => undefined)
            .then(() => (alive.current && last.current === key ? bridge.set(id, value, bounds) : undefined))
            .catch(() => {
                void bridge.set(id, null, null).catch(() => undefined);
                if (alive.current) setFailed(true);
            });
    };
    useLayoutEffect(() => {
        alive.current = true;
        last.current = '';
        return () => {
            alive.current = false;
            void bridge?.set(id, null, null).catch(() => undefined);
        };
    }, [bridge, id]);
    useLayoutEffect(() => {
        send();
    });
    useEffect(() => {
        if (!bridge || failed || !anchor.current) return;
        const readyTimeout = setTimeout(() => {
            void bridge.set(id, null, null).catch(() => undefined);
            if (alive.current) setFailed(true);
        }, 5000);
        const off = bridge.onAction((surface, action) => {
            if (surface === id) {
                if (action.type === 'size') clearTimeout(readyTimeout);
                current.current.onAction(action);
            }
        });
        let frame = 0;
        const schedule = () => {
            if (!frame)
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    send();
                    for (let node: Element | null = anchor.current; node; node = node.parentElement) {
                        if (node.getAnimations().some(animation => animation.playState === 'running')) {
                            schedule();
                            break;
                        }
                    }
                });
        };
        const observer = new ResizeObserver(schedule);
        observer.observe(anchor.current);
        const layout = new MutationObserver(schedule);
        layout.observe(document.documentElement, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
        });
        window.addEventListener('resize', schedule);
        document.addEventListener('scroll', schedule, true);
        document.addEventListener('animationstart', schedule, true);
        document.addEventListener('transitionrun', schedule, true);
        return () => {
            off();
            clearTimeout(readyTimeout);
            observer.disconnect();
            layout.disconnect();
            if (frame) cancelAnimationFrame(frame);
            window.removeEventListener('resize', schedule);
            document.removeEventListener('scroll', schedule, true);
            document.removeEventListener('animationstart', schedule, true);
            document.removeEventListener('transitionrun', schedule, true);
            if (failed) void bridge.set(id, null, null).catch(() => undefined);
        };
    }, [bridge, failed, id]);
    const fallback = !bridge || failed;
    const showFallback = fallback && !hidden && !((model.preview || model.footer) && failed);
    useLayoutEffect(() => {
        if (!fallback || !anchor.current || hidden) return;
        const report = () => {
            const height = anchor.current?.getBoundingClientRect().height;
            if (height) current.current.onAction({ type: 'size', height });
        };
        const observer = new ResizeObserver(report);
        observer.observe(anchor.current);
        report();
        return () => observer.disconnect();
    }, [fallback, hidden]);
    return (
        <div
            ref={anchor}
            data-native-surface={fallback ? undefined : 'ready'}
            data-browser-annotation-fallback={showFallback ? '' : undefined}
            style={{
                width,
                height: fallback ? undefined : height,
                maxHeight: model.maxHeight,
                visibility: hidden ? 'hidden' : undefined,
            }}
        >
            {showFallback &&
                (model.footer ? (
                    <AnnotationFooterCard model={{ ...model, id }} onAction={onAction} />
                ) : model.preview ? (
                    <AnnotationPreviewCard {...model} />
                ) : (
                    <AnnotationComposerCard model={{ ...model, id }} onAction={onAction} />
                ))}
        </div>
    );
}
