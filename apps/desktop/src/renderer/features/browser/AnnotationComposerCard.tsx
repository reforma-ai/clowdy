import { Button } from '@clowdy/components/Button';
import { Textarea } from '@clowdy/components/Textarea';
import { Trash } from '@clowdy/icons/14';
import { Comment, SendBold } from '@clowdy/icons/16';
import { MAX_BROWSER_COMMENT_CHARS } from '@clowdy/protocol';
import { useLayoutEffect, useRef, useState } from 'react';

import styles from './BrowserAnnotations.module.css';

import type { AnnotationSurfaceAction, AnnotationSurfaceModel } from '../../../shared/annotationSurface';

export function AnnotationComposerCard({
    model,
    onAction,
}: {
    model: AnnotationSurfaceModel;
    onAction: (action: AnnotationSurfaceAction) => void;
}) {
    const form = useRef<HTMLDivElement>(null);
    const measure = useRef<HTMLSpanElement>(null);
    const [wrapped, setWrapped] = useState(false);
    const previousWarning = useRef(model.warning);
    const multiline = model.editing || model.text.includes('\n') || wrapped;
    const canSave = !model.pending && !!model.text.trim() && model.canSave;

    useLayoutEffect(() => {
        const changed = previousWarning.current !== model.warning;
        previousWarning.current = model.warning;
        if (!changed || !model.warning || !form.current || matchMedia('(prefers-reduced-motion: reduce)').matches)
            return;
        const animation = form.current.animate(
            [
                { transform: 'translateX(0)' },
                { transform: 'translateX(-5px)' },
                { transform: 'translateX(5px)' },
                { transform: 'translateX(0)' },
            ],
            { duration: 220 }
        );
        return () => animation.cancel();
    }, [model.warning]);

    // Measure against the compact layout even when the field is full width, so
    // expanding a wrapped line cannot immediately collapse it again.
    useLayoutEffect(() => {
        if (!form.current || !measure.current || model.editing) return;
        const container = form.current;
        const text = measure.current;
        const check = () => {
            const reserve = parseFloat(getComputedStyle(container).columnGap) || 0;
            const button = container.querySelector('button');
            const buttonWidth = button?.getBoundingClientRect().width ?? 0;
            const field = container.querySelector('textarea')?.parentElement;
            const fieldStyle = field && getComputedStyle(field);
            const fieldInset = fieldStyle
                ? (parseFloat(fieldStyle.marginInlineStart) || 0) +
                  (parseFloat(fieldStyle.borderLeftWidth) || 0) +
                  (parseFloat(fieldStyle.borderRightWidth) || 0)
                : 0;
            if (container.clientWidth > 0) {
                setWrapped(
                    text.getBoundingClientRect().width + buttonWidth + reserve + fieldInset > container.clientWidth
                );
            }
        };
        check();
        const observer = new ResizeObserver(check);
        observer.observe(container);
        observer.observe(text);
        return () => observer.disconnect();
    }, [model.text, model.editing]);

    return (
        <div className={styles.surface}>
            <div
                data-origin={model.origin ?? 'left'}
                className={styles.editor}
                style={{ maxHeight: Math.max(0, model.maxHeight - 8) }}
                onKeyDown={event => {
                    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !model.pending) {
                        event.preventDefault();
                        onAction({ type: 'cancel' });
                    }
                }}
            >
                <div role="group" aria-label={model.editing ? 'Edit browser comment' : 'New browser comment'}>
                    {model.status && <div role="status">{model.status}</div>}
                    <div ref={form} className={styles.form} data-multiline={multiline || undefined}>
                        <div className={styles.measureClip} aria-hidden="true">
                            <span ref={measure} className={styles.measure}>
                                {model.text}
                            </span>
                        </div>
                        <Textarea
                            aria-label="Comment"
                            className={styles.field}
                            variant="inline"
                            size="md"
                            autoResize
                            autoFocus
                            placeholder="Add a comment…"
                            rows={1}
                            value={model.text}
                            maxLength={MAX_BROWSER_COMMENT_CHARS}
                            isDisabled={model.pending}
                            onKeyDown={event => {
                                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                                event.preventDefault();
                                if (canSave) onAction({ type: 'save' });
                            }}
                            onChange={text => onAction({ type: 'text', text })}
                        />
                        <div className={styles.actions}>
                            {model.editing && (
                                <Button
                                    size="xs"
                                    color="secondary"
                                    variant="filling"
                                    iconOnly
                                    className={styles.delete}
                                    aria-label="Delete comment"
                                    isDisabled={model.pending}
                                    onPress={() => onAction({ type: 'delete' })}
                                >
                                    <Trash aria-hidden />
                                </Button>
                            )}
                            {model.editing && (
                                <Button
                                    size="xs"
                                    rounded
                                    color="secondary"
                                    variant="filled"
                                    isDisabled={model.pending}
                                    onPress={() => onAction({ type: 'cancel' })}
                                >
                                    Cancel
                                </Button>
                            )}
                            <Button
                                size={model.editing ? 'xs' : 'sm'}
                                rounded
                                variant="filled"
                                color="accent"
                                iconOnly={!model.editing}
                                aria-label="Save comment"
                                isDisabled={!canSave}
                                isPending={model.pending}
                                onPress={() => onAction({ type: 'save' })}
                            >
                                {model.editing ? 'Save' : <SendBold aria-hidden />}
                            </Button>
                        </div>
                    </div>
                </div>
                {model.error && <div role="alert">{model.error}</div>}
            </div>
        </div>
    );
}

export function AnnotationPreviewCard({ text, maxHeight }: Pick<AnnotationSurfaceModel, 'text' | 'maxHeight'>) {
    return (
        <div className={styles.surface}>
            <div role="tooltip" className={styles.previewCard} style={{ maxHeight: Math.max(0, maxHeight - 8) }}>
                {text}
            </div>
        </div>
    );
}

export function AnnotationFooterCard({
    model,
    onAction,
}: {
    model: AnnotationSurfaceModel;
    onAction: (action: AnnotationSurfaceAction) => void;
}) {
    const footer = model.footer;
    if (!footer || footer.count === 0) return null;
    return (
        <div className={styles.surface}>
            <div className={styles.footer} aria-label="Browser comment actions">
                <span>
                    <Comment aria-hidden />
                    {footer.count} {footer.count === 1 ? 'comment' : 'comments'}
                </span>
                <Button
                    size="xs"
                    variant="filling"
                    color="secondary"
                    isDisabled={!footer.canDiscard}
                    onPress={() => onAction({ type: 'discard' })}
                >
                    Discard
                </Button>
                <Button
                    size="xs"
                    variant="filled"
                    color="accent"
                    isDisabled={!model.canSave}
                    onPress={() => onAction({ type: 'send' })}
                >
                    Send
                </Button>
            </div>
        </div>
    );
}
