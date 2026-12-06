import { Button } from '@clowdy/components/Button';
import { Textarea } from '@clowdy/components/Textarea';
import { Close, Trash } from '@clowdy/icons/14';
import { SendBold } from '@clowdy/icons/16';
import { MAX_BROWSER_COMMENT_CHARS } from '@clowdy/protocol';

import styles from './BrowserAnnotations.module.css';

import type { AnnotationSurfaceAction, AnnotationSurfaceModel } from '../../../shared/annotationSurface';

export function AnnotationComposerCard({
    model,
    onAction,
}: {
    model: AnnotationSurfaceModel;
    onAction: (action: AnnotationSurfaceAction) => void;
}) {
    return (
        <div className={styles.surface}>
            <div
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
                    <div className={styles.form}>
                        <Textarea
                            aria-label="Comment"
                            className={styles.field}
                            variant="inline"
                            size="sm"
                            autoResize
                            autoFocus
                            placeholder="Add a comment…"
                            rows={1}
                            value={model.text}
                            maxLength={MAX_BROWSER_COMMENT_CHARS}
                            isDisabled={model.pending}
                            onChange={text => onAction({ type: 'text', text })}
                        />
                        <div className={styles.actions}>
                            {model.editing && (
                                <Button
                                    size="xs"
                                    color="secondary"
                                    variant="transparent"
                                    iconOnly
                                    aria-label="Delete comment"
                                    isDisabled={model.pending}
                                    onPress={() => onAction({ type: 'delete' })}
                                >
                                    <Trash aria-hidden />
                                </Button>
                            )}
                            <Button
                                size="xs"
                                color="secondary"
                                variant="transparent"
                                iconOnly
                                aria-label="Cancel"
                                isDisabled={model.pending}
                                onPress={() => onAction({ type: 'cancel' })}
                            >
                                <Close aria-hidden />
                            </Button>
                            <Button
                                size="sm"
                                rounded
                                variant="filled"
                                color="accent"
                                iconOnly
                                aria-label="Save comment"
                                isDisabled={model.pending || !model.text.trim() || !model.canSave}
                                isPending={model.pending}
                                onPress={() => onAction({ type: 'save' })}
                            >
                                <SendBold aria-hidden />
                            </Button>
                        </div>
                    </div>
                </div>
                {model.error && <div role="alert">{model.error}</div>}
            </div>
        </div>
    );
}
