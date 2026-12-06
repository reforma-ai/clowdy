import { Button } from '@clowdy/components/Button';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { Editor } from '@clowdy/icons/16';
import { browserAnnotationSchema, MAX_BROWSER_COMMENT_CHARS, MAX_BROWSER_COMMENTS } from '@clowdy/protocol';
import { useEffect, useRef, useState } from 'react';

import {
    abandonDraftCapture,
    acquireDraftCapture,
    associateDraftCapture,
    uploadDraftCapture,
} from '../chats/annotationCapture';
import {
    addAnnotationReference,
    annotationDraftOf,
    deleteDraftAnnotation,
    refreshAnnotationDraft,
    replaceDraftAnnotations,
    setAnnotationDraft,
    useAnnotations,
} from '../chats/composerAnnotations';
import styles from './BrowserAnnotations.module.css';

import type { BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
    BrowserAnnotationSelection,
} from '../../../shared/browserAnnotation';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';

type Scope = { projectId: ProjectId; owner: string; tabId: string };
type Bridge = (command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult>;
type Subscribe = (listener: (event: BrowserAnnotationEvent) => void) => () => void;
type Pending = { id: string; selection: BrowserAnnotationSelection; tabId: string };
const pendingByOwner = new Map<string, Pending>();

export function annotationOwner(
    projectId: string,
    chatId: string | null | undefined,
    draftId: string | null | undefined
): string {
    return chatId ?? (draftId ? `@new-chat:${projectId}:${draftId}` : '');
}

function persistText(owner: string, id: string | undefined, text: string) {
    if (!setAnnotationDraft(owner, { ...annotationDraftOf(owner), annotationEdit: { id, text } }))
        throw new Error('Could not save the comment draft');
}

function selectionFile(data: string): File {
    if (!data.startsWith('data:image/png;base64,') || data.length > 4 * 1024 * 1024 + 32)
        throw new Error('Invalid captured screenshot');
    const encoded = data.slice('data:image/png;base64,'.length);
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    return new File([bytes], 'browser-comment.png', { type: 'image/png' });
}

/** All durable mutations retain the scope and revision of the editor which initiated them. */
export async function saveNewAnnotation(transport: Transport, scope: Scope, pending: Pending, comment: string) {
    const { owner, projectId } = scope;
    const { id, selection } = pending;
    // The previous request may have saved and released the pin but lost its reply.
    // Check the authoritative collection before trying to reacquire a tombstoned pin.
    const prior = (await refreshAnnotationDraft(transport, projectId, owner)).annotations.find(item => item.id === id);
    if (prior) {
        const expected = browserAnnotationSchema.parse({
            ...prior,
            comment: comment.trim(),
            page: selection.page,
            viewport: selection.viewport,
            target: selection.target,
        });
        if (JSON.stringify(browserAnnotationSchema.parse(prior)) !== JSON.stringify(expected))
            throw new Error('A different version of this comment was saved');
        await transport.releaseAnnotationCapture(projectId, owner, id);
        const draft = annotationDraftOf(owner);
        if (
            !setAnnotationDraft(owner, {
                ...draft,
                annotationCaptures: draft.annotationCaptures?.filter(pin => pin !== id),
            })
        )
            throw new Error('Could not finish saving the comment locally');
        if (draft.annotationCaptures?.includes(id)) addAnnotationReference(owner, prior);
        return prior;
    }
    await acquireDraftCapture(transport, projectId, owner, id);
    const image =
        (await transport.getAnnotationCapture(projectId, owner, id)) ??
        (await uploadDraftCapture(transport, projectId, owner, id, selectionFile(selection.image)));
    const annotation: BrowserAnnotation = {
        version: 1,
        id,
        owner: { projectId, draftId: owner },
        comment: comment.trim(),
        page: selection.page,
        viewport: selection.viewport,
        target: selection.target,
        screenshotId: image.id,
    };
    if (!(await associateDraftCapture(transport, projectId, owner, id, image, annotation)))
        throw new Error('Could not save the comment');
    addAnnotationReference(owner, annotation);
    return annotation;
}

export function useBrowserAnnotations(
    bridge: Bridge | undefined,
    transport: Transport | undefined,
    scope: Scope | undefined,
    createDraft?: () => void,
    subscribe?: Subscribe
) {
    const owner = scope?.owner ?? '';
    const annotations = useAnnotations(owner);
    const [mode, setMode] = useState(false);
    const [editor, setEditor] = useState<{ owner: string; id?: string }>();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [displayed, setDisplayed] = useState<AnnotationDraftState>();
    const current = useRef({ scope, mode, annotations, editor });
    current.current = { scope, mode, annotations, editor };
    const mutation = useRef<string | undefined>(undefined);
    const valid = !!scope && !!bridge && !!transport;
    const tabId = scope?.tabId;
    const projectId = scope?.projectId;
    const edit = editor?.owner === owner ? editor : undefined;
    const capture = pendingByOwner.get(owner);
    const text = annotationDraftOf(owner).annotationEdit?.text ?? '';
    const serial = useRef<Promise<unknown>>(Promise.resolve());
    const knownScopes = useRef(new Map<string, Scope>());
    const received = useRef(new Map<string, number>());
    const scopeKey = (bound: Pick<Scope, 'owner' | 'tabId'>) => JSON.stringify([bound.owner, bound.tabId]);

    // Serialise commands so delayed cleanup cannot tear down the session which follows it.
    function command(input: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> {
        const result = serial.current.then(() => bridge!(input));
        serial.current = result.catch(() => undefined);
        return result;
    }

    /** Saved comments remain editable even when their old document can no longer show a marker. */
    async function openExisting(bound: Scope, id: string) {
        if (!transport || mutation.current || pendingByOwner.has(bound.owner)) return;
        try {
            const state = await refreshAnnotationDraft(transport, bound.projectId, bound.owner);
            const fresh = state.annotations.find(annotation => annotation.id === id);
            if (!fresh || current.current.scope?.owner !== bound.owner || !current.current.mode) return;
            setDisplayed(state);
            persistText(bound.owner, id, fresh.comment);
            setEditor({ owner: bound.owner, id });
        } catch {
            if (current.current.scope?.owner === bound.owner) setError('Could not load the browser comment');
        }
    }

    useEffect(() => {
        setError('');
        setDisplayed(undefined);
        const saved = annotationDraftOf(owner).annotationEdit;
        setEditor(saved ? { owner, id: saved.id } : undefined);
        setPending(false);
        if (!valid) return;
        let alive = true;
        void refreshAnnotationDraft(transport!, projectId!, owner)
            .then(state => {
                if (alive) setDisplayed(state);
            })
            .catch(() => {
                if (alive) setError('Could not load browser comments');
            });
        return () => {
            alive = false;
        };
    }, [owner, projectId, valid, transport]);

    function isActive(bound: Scope): boolean {
        return (
            current.current.mode &&
            current.current.scope?.owner === bound.owner &&
            current.current.scope.tabId === bound.tabId
        );
    }

    async function receiveResult(bound: Scope, result: BrowserAnnotationResult, live = () => true) {
        const active = () => live() && isActive(bound);
        const selection = result.selection;
        if (selection) {
            // Main generates the stable ID on the first committed selection. Shift-region
            // additions share that ID but carry increasing sequence numbers.
            const key = selection.annotationId && JSON.stringify([scopeKey(bound), selection.annotationId]);
            if (key && (received.current.get(key) ?? -1) >= selection.sequence) return;
            if (key) {
                received.current.set(key, selection.sequence);
                if (received.current.size > 128) received.current.delete(received.current.keys().next().value!);
            }
            const draft = annotationDraftOf(bound.owner);
            if (selection.annotationId && draft.annotations.some(item => item.id === selection.annotationId)) return;
            const existing = pendingByOwner.get(bound.owner);
            // A saved pin holds a particular screenshot. Do not quietly replace it
            // while the user is retrying a previous uncertain save.
            if (existing && draft.annotationCaptures?.includes(existing.id)) {
                if (active()) setError('Finish saving or cancel the previous comment before selecting again');
                return;
            }
            if (mutation.current !== bound.owner && !draft.annotationEdit?.id) {
                const item = {
                    id: selection.annotationId ?? existing?.id ?? crypto.randomUUID(),
                    selection,
                    tabId: bound.tabId,
                };
                // Captures already completed by the guest survive a later chat switch.
                pendingByOwner.set(bound.owner, item);
                persistText(bound.owner, undefined, draft.annotationEdit?.text ?? '');
                if (active()) {
                    setError('');
                    setEditor({ owner: bound.owner });
                    if (!selection.annotationId) {
                        await command({
                            type: 'bind',
                            tabId: bound.tabId,
                            owner: bound.owner,
                            annotationId: item.id,
                            sequence: selection.sequence,
                        }).catch(() => {
                            if (active())
                                setError('The selected area is no longer available. Your comment can still be saved');
                        });
                    }
                }
            }
        }
        if (!active()) return;
        if (result.reason === 'sensitive-surface')
            setError('Comments are unavailable while a password field or embedded frame is visible');
        else if (result.reason === 'capture-too-large') setError('The screenshot is too large. Try a smaller viewport');
        else if (result.reason === 'capture-changed') setError('The selected area changed. Select it again');
        else if (result.reason === 'unavailable') setError('Browser comments are unavailable on this page');
        if (result.active === false) {
            setMode(false);
            return;
        }
        if (
            result.markerId &&
            !mutation.current &&
            current.current.annotations.some(item => item.id === result.markerId)
        )
            await openExisting(bound, result.markerId);
    }

    // Subscribe once, independently of the active owner; a late pushed capture is still
    // routed to the scope which initiated it. The listener reads the latest state.
    const receive = useRef(receiveResult);
    receive.current = receiveResult;
    useEffect(() => {
        if (!subscribe) return;
        return subscribe(event => {
            const bound = knownScopes.current.get(scopeKey(event));
            if (!bound) return;
            void receive.current(bound, event.result).catch(() => {
                if (isActive(bound)) setError('Could not save the comment draft');
            });
        });
    }, [subscribe]);

    useEffect(() => {
        if (!valid || !mode) return;
        let alive = true;
        let timer: ReturnType<typeof setTimeout>;
        let lastSequence = -1;
        const context = { tabId: tabId!, owner, projectId: projectId! };
        const key = scopeKey(context);
        knownScopes.current.set(key, context);
        if (knownScopes.current.size > 128) knownScopes.current.delete(knownScopes.current.keys().next().value!);
        const run = async () => {
            if (subscribe || !alive) return;
            try {
                const result = await command({ tabId: context.tabId, owner, type: 'poll' });
                if (!result.selection || result.selection.sequence > lastSequence) {
                    if (result.selection) lastSequence = result.selection.sequence;
                    await receive.current(context, result, () => alive);
                }
                if (alive && result.active !== false) timer = setTimeout(run, 150);
            } catch (failure) {
                if (alive) {
                    const message = failure instanceof Error ? failure.message : '';
                    if (
                        message.includes('marked screenshot is too large') ||
                        message.includes('Annotation image is too large')
                    ) {
                        setError('The screenshot is too large. Try a smaller viewport');
                        timer = setTimeout(run, 150);
                    } else if (
                        message.includes('Selection changed') ||
                        message.includes('Page changed during capture')
                    ) {
                        setError('The selected area changed. Select it again');
                        timer = setTimeout(run, 150);
                    } else {
                        setError('Browser comments are unavailable on this page');
                        setMode(false);
                    }
                }
            }
        };
        void command({ tabId: context.tabId, owner, type: 'start' })
            .then(result => {
                if (!alive) return;
                if (result.active === false) {
                    setError('Could not start browser comments');
                    setMode(false);
                    return;
                }
                return command({
                    tabId: context.tabId,
                    owner,
                    type: 'markers',
                    markers: [...current.current.annotations],
                }).then(run);
            })
            .catch(() => {
                if (alive) {
                    setError('Could not start browser comments');
                    setMode(false);
                }
            });
        return () => {
            alive = false;
            clearTimeout(timer);
            void command({ tabId: context.tabId, owner, type: 'stop' }).catch(() => undefined);
        };
    }, [valid, mode, tabId, owner, projectId, bridge, transport, subscribe]);

    useEffect(() => {
        if (valid && mode)
            void command({ type: 'markers', tabId: tabId!, owner, markers: [...annotations] }).catch(() => undefined);
    }, [annotations, valid, mode, tabId, owner, bridge]);

    const enabled = mode && valid;
    const finish = (key: string, id?: string) => {
        const draft = annotationDraftOf(key);
        if (draft.annotationEdit?.id === id) setAnnotationDraft(key, { ...draft, annotationEdit: undefined });
        if (current.current.scope?.owner === key) setEditor(undefined);
    };
    async function mutate(action: 'save' | 'cancel' | 'delete') {
        if (!scope || !transport || !edit || mutation.current) return;
        const bound = scope;
        const selection = pendingByOwner.get(bound.owner);
        const snapshot = displayed;
        const submittedText = text;
        const id = edit.id;
        mutation.current = bound.owner;
        setPending(true);
        setError('');
        try {
            if (action === 'save') {
                if (id) {
                    if (!snapshot) throw new Error('Reload the comment before editing');
                    await replaceDraftAnnotations(
                        transport,
                        bound.projectId,
                        bound.owner,
                        snapshot.revision,
                        snapshot.annotations.map(item =>
                            item.id === id ? { ...item, comment: submittedText.trim() } : item
                        )
                    );
                } else {
                    if (!selection) throw new Error('Select the page again');
                    await saveNewAnnotation(transport, bound, selection, submittedText);
                    pendingByOwner.delete(bound.owner);
                    if (
                        current.current.scope?.owner === bound.owner &&
                        current.current.scope.tabId === selection.tabId &&
                        current.current.mode
                    )
                        await command({
                            type: 'markers',
                            owner: bound.owner,
                            tabId: selection.tabId,
                            markers: [...annotationDraftOf(bound.owner).annotations],
                        }).catch(() => undefined);
                }
            } else if (action === 'delete' && id) {
                if (!snapshot) throw new Error('Reload the comment before deleting');
                await deleteDraftAnnotation(transport, bound.projectId, bound.owner, snapshot, id);
            } else if (!id && selection) {
                if (annotationDraftOf(bound.owner).annotationCaptures?.includes(selection.id))
                    await abandonDraftCapture(transport, bound.projectId, bound.owner, selection.id);
                pendingByOwner.delete(bound.owner);
            }
            if (
                !id &&
                current.current.scope?.owner === bound.owner &&
                current.current.scope.tabId === bound.tabId &&
                current.current.mode
            )
                await command({ type: 'dismiss', owner: bound.owner, tabId: bound.tabId }).catch(() => undefined);
            finish(bound.owner, id);
            const next = await refreshAnnotationDraft(transport, bound.projectId, bound.owner);
            if (current.current.scope?.owner === bound.owner) setDisplayed(next);
        } catch {
            toast.error({ message: 'Could not update browser comment. Your draft is still available' });
            if (current.current.scope?.owner === bound.owner) setError('Could not update the comment. Try again');
        } finally {
            mutation.current = undefined;
            if (current.current.scope?.owner === bound.owner) setPending(false);
        }
    }

    return {
        button: bridge && (
            <Button
                variant="filling"
                color="secondary"
                className={styles.activeToggle}
                size="sm"
                iconOnly
                aria-label="Browser comments"
                aria-pressed={enabled}
                tooltip={
                    enabled
                        ? 'Click to comment or drag to select. Hold Shift to add areas and Space to use the page'
                        : 'Point at elements to add comments'
                }
                tooltipPlacement="bottom"
                isDisabled={!valid && !createDraft}
                onPress={() => {
                    if (!valid && createDraft) createDraft();
                    setMode(value => !value);
                }}
            >
                <Editor aria-hidden />
            </Button>
        ),
        editor: valid && ((enabled && (edit || annotations.length > 0)) || error) && (
            <div className={styles.editor} data-enabled={enabled || undefined}>
                {enabled && !edit && (
                    <>
                        {annotations.length > 0 && (
                            <ListBox
                                aria-label="Browser comment drafts"
                                onAction={id => scope && void openExisting(scope, String(id))}
                            >
                                {annotations.map((item, index) => (
                                    <ListBoxItem
                                        key={item.id}
                                        id={item.id}
                                        text={`${index + 1}. ${item.comment.slice(0, 120)}`}
                                        description={item.page.title || item.page.url}
                                    />
                                ))}
                            </ListBox>
                        )}
                    </>
                )}
                {enabled && edit && (
                    <div
                        className={styles.form}
                        role="group"
                        aria-label={edit.id ? 'Edit browser comment' : 'New browser comment'}
                    >
                        {!edit.id && !capture && (
                            <div role="status">Select the page again to attach a screenshot to this comment</div>
                        )}
                        {!edit.id && capture && (
                            <img className={styles.preview} src={capture.selection.image} alt="Selected page area" />
                        )}
                        <Textarea
                            aria-label="Comment"
                            autoResize
                            value={text}
                            maxLength={MAX_BROWSER_COMMENT_CHARS}
                            isDisabled={pending}
                            onChange={value => {
                                try {
                                    persistText(owner, edit.id, value);
                                } catch {
                                    setError('Could not save the comment draft');
                                }
                            }}
                        />
                        {!edit.id && annotations.length >= MAX_BROWSER_COMMENTS && (
                            <div role="status">Delete a comment before adding another</div>
                        )}
                        <div className={styles.actions}>
                            {edit.id && (
                                <Button
                                    color="secondary"
                                    variant="ghost"
                                    onPress={() => void mutate('delete')}
                                    isDisabled={pending}
                                >
                                    Delete
                                </Button>
                            )}
                            <Button
                                color="secondary"
                                variant="filling"
                                onPress={() => void mutate('cancel')}
                                isDisabled={pending}
                            >
                                Cancel
                            </Button>
                            <Button
                                onPress={() => void mutate('save')}
                                isDisabled={
                                    pending ||
                                    !text.trim() ||
                                    (!edit.id && (!capture || annotations.length >= MAX_BROWSER_COMMENTS))
                                }
                                isPending={pending}
                            >
                                Save comment
                            </Button>
                        </div>
                    </div>
                )}
                {error && <div role="alert">{error}</div>}
            </div>
        ),
    };
}
