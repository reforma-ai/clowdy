import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, AttentionTriangle, Close as CloseIcon, Completed, Info } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
    UNSTABLE_Toast as AriaToast,
    UNSTABLE_ToastContent as AriaToastContent,
    UNSTABLE_ToastQueue as AriaToastQueue,
    UNSTABLE_ToastRegion as AriaToastRegion,
    Text,
    ToastProps,
} from 'react-aria-components';

import { Button } from '../Button';
import { ProgressBar } from '../ProgressBar';
import { Show } from '../Show';
import { Spinner } from '../Spinner';
import styles from './Toast.module.css';

import type { ComponentType, ReactElement, ReactNode, SVGProps } from 'react';

/** Options for toast.show / toast.error / toast.success / toast.info / toast.warning */
export type ToastOptions = {
    title?: string;
    message?: string;
    type?: 'default' | 'info' | 'accent' | 'warning' | 'success' | 'error';
    timeout?: number;
    /** Where the toast comes from, such as a space with its icon, written after the message as plain text. */
    source?: { label: string; icon?: ReactNode };
    progress?: ToastProgress;
    /** Words that change while the toast is up, in the place of the title (`toast.status`). */
    status?: ToastStatus;
    /** Shows ongoing work beside the toast text. */
    spinner?: boolean;
    cancel?: { label: string; onPress: () => void };
    /** A button beside the message. Pressing it runs `onPress` and closes the toast. */
    action?: { label: string; onPress: () => void };
    /** Opens a link in a new window and keeps the toast open. */
    actionLink?: { label: string; href: string };
    /** Makes the toast pressable without adding a visible action button. */
    press?: { label: string; onPress: () => void };
    /** Dark on a light page, light on a dark page. On unless set to false. */
    contrast?: boolean;
};

/** What a toast is about, as a mark. A host with rounded toasts shows it in the place of the line (`data-toast-icon`). An error has no cross: beside the close button it would look like another one. */
const TYPE_ICONS: Partial<Record<NonNullable<ToastOptions['type']>, ComponentType<SVGProps<SVGSVGElement>>>> = {
    info: Info,
    accent: AttentionCircle,
    warning: AttentionTriangle,
    success: Completed,
    error: AttentionCircle,
};

interface ToastStatus {
    subscribe: (listener: () => void) => () => void;
    getSnapshot: () => string;
}

interface ToastProgress {
    total: number;
    format?: (value: number | null) => string;
    subscribe: (listener: () => void) => () => void;
    getSnapshot: () => { value: number | null };
}

const ToastProgressContent = observer(function ToastProgressContent({
    progress,
    title,
}: {
    progress: ToastProgress;
    title?: string;
}) {
    const { value } = useSyncExternalStore(progress.subscribe, progress.getSnapshot);
    const description = progress.format
        ? progress.format(value)
        : value === null
          ? undefined
          : m.common_items_processed({ count: value, total: progress.total });
    return (
        <>
            {description !== undefined && description !== title && <Text slot="description">{description}</Text>}
            <ProgressBar
                className={styles.progress}
                aria-label={title ?? m.common_progress()}
                value={value ?? undefined}
                isIndeterminate={value === null}
                maxValue={progress.total}
            />
        </>
    );
});

function ToastStatusContent({ status }: { status: ToastStatus }) {
    return <Text slot="title">{useSyncExternalStore(status.subscribe, status.getSnapshot)}</Text>;
}

const queue = new AriaToastQueue<ToastOptions>();

type ToastInput = ToastProps<ToastOptions> & { wheelInversion?: (event: WheelEvent) => boolean | undefined };

/** How far up a finger takes a toast before letting go of it closes it, in pixels. A toast is low, so this is most of it. */
const SWIPE_UP = 20;
/** How long a toast that was swiped up takes to leave, in milliseconds. */
const LEAVE_MS = 160;

export function Toast({ wheelInversion, ...props }: ToastInput) {
    const ref = useRef<HTMLDivElement>(null);
    const touch = useRef<{ id: number; x: number; y: number; canGoUp: boolean; moved?: 'right' | 'up' } | null>(null);
    const suppressClick = useRef(false);

    useEffect(() => {
        const node = ref.current;
        if (!node || props.toast.content.cancel) return;
        let distance = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wheel = (event: WheelEvent) => {
            if (
                event.ctrlKey ||
                event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
                Math.abs(event.deltaX) <= Math.abs(event.deltaY)
            )
                return;
            // A Mac with natural scrolling reports rightward finger movement as a negative delta.
            // The native bridge reports inversion so the gesture stays physical when the setting is off.
            const deltaX = wheelInversion?.(event) === false ? -event.deltaX : event.deltaX;
            if (deltaX >= 0 && distance === 0) return;
            event.preventDefault();
            distance = Math.max(0, distance - deltaX);
            node.style.transform = `translateX(${Math.min(distance, 100)}px)`;
            clearTimeout(timer);
            if (distance >= 70) {
                queue.close(props.toast.key);
                distance = 0;
            } else {
                timer = setTimeout(() => {
                    distance = 0;
                    node.style.transform = '';
                }, 220);
            }
        };
        node.addEventListener('wheel', wheel, { passive: false });
        return () => {
            node.removeEventListener('wheel', wheel);
            clearTimeout(timer);
        };
    }, [props.toast.key, wheelInversion]);

    return (
        <AriaToast
            {...props}
            ref={ref}
            // React Aria makes a toast a non-modal `alertdialog`; this mark lets the page tell it from a dialog that has taken it over.
            data-toast=""
            className={cn(styles.toast, props.className)}
            // A button in the toast keeps the event to itself, and a swipe may start on it.
            onPointerDownCapture={event => {
                suppressClick.current = false;
                if (props.toast.content.cancel || event.pointerType !== 'touch') return;
                // A toast leaves over the edge it stands at: to the right always, and up from the top of the screen.
                const canGoUp = event.currentTarget.getBoundingClientRect().top < window.innerHeight / 2;
                touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY, canGoUp };
                event.currentTarget.style.transition = '';
            }}
            onPointerMove={event => {
                const start = touch.current;
                if (!start || start.id !== event.pointerId) return;
                const dx = event.clientX - start.x;
                const dy = event.clientY - start.y;
                if (!start.moved) {
                    if (dx > 8 && dx > Math.abs(dy) * 1.3) start.moved = 'right';
                    else if (start.canGoUp && dy < -8 && -dy > Math.abs(dx) * 1.3) start.moved = 'up';
                    if (start.moved) event.currentTarget.setPointerCapture(event.pointerId);
                }
                if (start.moved === 'right') event.currentTarget.style.transform = `translateX(${Math.max(0, dx)}px)`;
                if (start.moved === 'up') event.currentTarget.style.transform = `translateY(${Math.min(0, dy)}px)`;
            }}
            onPointerUp={event => {
                const start = touch.current;
                if (!start || start.id !== event.pointerId) return;
                touch.current = null;
                if (!start.moved) return;
                suppressClick.current = true;
                const { style } = event.currentTarget;
                if (start.moved === 'right' && event.clientX - start.x >= 70) queue.close(props.toast.key);
                else if (start.moved === 'up' && start.y - event.clientY >= SWIPE_UP) {
                    style.transition = `transform ${LEAVE_MS}ms ease-in, opacity ${LEAVE_MS}ms ease-in`;
                    style.transform = 'translateY(-150%)';
                    style.opacity = '0';
                    setTimeout(() => queue.close(props.toast.key), LEAVE_MS);
                } else style.transform = '';
            }}
            onPointerCancel={event => {
                touch.current = null;
                event.currentTarget.style.transform = '';
            }}
            onClickCapture={event => {
                if (!suppressClick.current || event.detail === 0) return;
                suppressClick.current = false;
                event.preventDefault();
                event.stopPropagation();
            }}
        />
    );
}

export const ToastRegion = observer(function ToastRegion({
    wheelInversion,
    wrapToast,
}: {
    wheelInversion?: (event: WheelEvent) => boolean | undefined;
    wrapToast?: (node: ReactElement) => ReactElement;
} = {}) {
    const closeLabel = m.common_close();
    const sourceConnector = m.common_toast_source_connector();
    return (
        <AriaToastRegion queue={queue} className={styles.region} data-toast-region="">
            {({ toast: t }) => {
                // The spinner and the bar already say what is going on.
                const TypeIcon =
                    t.content.spinner || t.content.progress ? undefined : TYPE_ICONS[t.content.type ?? 'default'];
                const node = (
                    <Toast
                        toast={t}
                        wheelInversion={wheelInversion}
                        data-type={t.content.type ?? 'default'}
                        data-contrast={t.content.contrast === false ? 'false' : undefined}
                        data-toast-status={t.content.status ? '' : undefined}
                    >
                        {t.content.press && (
                            <button
                                type="button"
                                className={styles.pressTarget}
                                aria-label={t.content.press.label}
                                onClick={() => {
                                    t.content.press?.onPress();
                                    queue.close(t.key);
                                }}
                            />
                        )}
                        <div className={styles.body} data-toast-body="">
                            <div className={styles.line} data-toast-line="" aria-hidden />
                            {TypeIcon && (
                                <span className={styles.typeIcon} data-toast-icon="" aria-hidden>
                                    <TypeIcon width={16} height={16} />
                                </span>
                            )}
                            {t.content.spinner && (
                                <span className={styles.spinner} data-toast-spinner="">
                                    <Spinner size="xs" aria-hidden="true" />
                                </span>
                            )}
                            <div className={styles.content} data-toast-content="">
                                <AriaToastContent>
                                    {t.content.status && <ToastStatusContent status={t.content.status} />}
                                    <Show when={t.content.title != null}>
                                        <Text slot="title">{t.content.title}</Text>
                                    </Show>

                                    <Show when={t.content.message != null || t.content.source != null}>
                                        <Text slot="description">
                                            {t.content.message}
                                            {t.content.message != null && t.content.source != null && sourceConnector}
                                            {t.content.source && (
                                                <span className={styles.source}>
                                                    {t.content.source.icon != null && (
                                                        <span className={styles.sourceIcon} aria-hidden="true">
                                                            {t.content.source.icon}
                                                        </span>
                                                    )}
                                                    <span className={styles.sourceLabel}>{t.content.source.label}</span>
                                                </span>
                                            )}
                                        </Text>
                                    </Show>
                                    {t.content.progress && (
                                        <ToastProgressContent progress={t.content.progress} title={t.content.title} />
                                    )}
                                </AriaToastContent>
                            </div>
                        </div>

                        {(t.content.actionLink || t.content.action) && (
                            <div className={styles.actions}>
                                {t.content.actionLink && (
                                    <Button
                                        variant="filled"
                                        color="secondary"
                                        size="xs"
                                        className={styles.action}
                                        href={t.content.actionLink.href}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        {t.content.actionLink.label}
                                    </Button>
                                )}
                                {t.content.action && (
                                    <Button
                                        variant="filled"
                                        color="secondary"
                                        size="xs"
                                        className={styles.action}
                                        onPress={() => {
                                            t.content.action?.onPress();
                                            queue.close(t.key);
                                        }}
                                    >
                                        {t.content.action.label}
                                    </Button>
                                )}
                            </div>
                        )}

                        {t.content.cancel ? (
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                className={styles.close}
                                onPress={t.content.cancel.onPress}
                            >
                                {t.content.cancel.label}
                            </Button>
                        ) : (
                            <Button
                                iconOnly
                                slot="close"
                                aria-label={closeLabel}
                                variant="filling"
                                color="secondary"
                                size="sm"
                                className={styles.close}
                            >
                                <CloseIcon />
                            </Button>
                        )}
                    </Toast>
                );
                return wrapToast ? wrapToast(node) : node;
            }}
        </AriaToastRegion>
    );
});

/** Simple imperative API: toast.show / .error / .success / .info / .warning */
export const toast = {
    queue,
    /** Persistent toast with a progress bar. Closing it does not cancel the operation. */
    progress: ({
        title,
        total,
        format,
        cancel,
        initialValue = 0,
    }: {
        title: string;
        total: number;
        format?: (value: number | null) => string;
        cancel?: { label: string; onPress: () => void };
        initialValue?: number | null;
    }) => {
        let snapshot: { value: number | null } = { value: initialValue };
        const listeners = new Set<() => void>();
        const key = queue.add({
            title,
            type: 'info',
            cancel,
            progress: {
                total,
                format,
                subscribe: listener => {
                    listeners.add(listener);
                    return () => void listeners.delete(listener);
                },
                getSnapshot: () => snapshot,
            },
        });
        return {
            update: (next: number | null) => {
                snapshot = { value: next };
                for (const listener of listeners) listener();
            },
            close: () => queue.close(key),
        };
    },
    /** A toast for a state that lasts, such as a lost connection: it stays until the state is over, and its words follow it. Closing it changes nothing about the state. */
    status: (text: string) => {
        let snapshot = text;
        const listeners = new Set<() => void>();
        const key = queue.add({
            type: 'default',
            spinner: true,
            status: {
                subscribe: listener => {
                    listeners.add(listener);
                    return () => void listeners.delete(listener);
                },
                getSnapshot: () => snapshot,
            },
        });
        return {
            update: (next: string) => {
                snapshot = next;
                for (const listener of listeners) listener();
            },
            close: () => queue.close(key),
        };
    },
    show: (options: ToastOptions) =>
        queue.add({ ...options, type: options.type ?? 'default' }, { timeout: options.timeout ?? 3000 }),
    success: (options: ToastOptions) =>
        queue.add({ ...options, type: 'success' }, { timeout: options.timeout ?? 3000 }),
    error: (options: ToastOptions) => queue.add({ ...options, type: 'error' }, { timeout: options.timeout ?? 5000 }),
    info: (options: ToastOptions) => queue.add({ ...options, type: 'info' }, { timeout: options.timeout ?? 3000 }),
    warning: (options: ToastOptions) =>
        queue.add({ ...options, type: 'warning' }, { timeout: options.timeout ?? 3000 }),
};
