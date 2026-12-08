import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import { Comment, Editor } from '@clowdy/icons/16';
import { browserAnnotationSchema, MAX_BROWSER_COMMENTS } from '@clowdy/protocol';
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
import { useDraftSender } from '../chats/composerBridge';
import { useDraftSending } from '../chats/draftSending';
import { AnnotationSurface } from './AnnotationSurface';
import styles from './BrowserAnnotations.module.css';
import { annotationComposerDock } from './browserAnnotationDock';

import type { BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
    BrowserAnnotationSelection,
} from '../../../shared/browserAnnotation';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';

type Scope = { projectId: ProjectId; owner: string; tabId: string; sessionId?: string; epoch?: number };
type Bridge = (command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult>;
type Subscribe = (listener: (event: BrowserAnnotationEvent) => void) => () => void;
type Pending = { id: string; selection: BrowserAnnotationSelection; tabId: string; epoch?: number };
const pendingByOwner = new Map<string, Pending>();
let annotationSessionEpoch = 0;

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
    subscribe?: Subscribe,
    pageArea?: { x: number; y: number; width: number; height: number }
) {
    const owner = scope?.owner ?? '';
    const annotations = useAnnotations(owner);
    const sendDraft = useDraftSender(owner);
    const sendingDraft = useDraftSending(owner);
    const [mode, setMode] = useState(false);
    const [editorHeight, setEditorHeight] = useState(44);
    const [hovered, setHovered] = useState<{
        owner: string;
        tabId: string;
        marker: NonNullable<BrowserAnnotationResult['markerHover']>;
    }>();
    const [previewId, setPreviewId] = useState<string>();
    const [previewHeight, setPreviewHeight] = useState(44);
    const [suspended, setSuspended] = useState(false);
    const [warning, setWarning] = useState(0);
    const warned = useRef<string | undefined>(undefined);
    const [liveAnchor, setLiveAnchor] = useState<{
        tabId: string;
        owner: string;
        id: string;
        position: BrowserAnnotationResult['position'];
    }>();
    const [markerAnchor, setMarkerAnchor] = useState<BrowserAnnotationResult['markerAnchor']>();
    const [editor, setEditor] = useState<{ owner: string; id?: string }>();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [displayed, setDisplayed] = useState<AnnotationDraftState>();
    const current = useRef({ scope, mode, annotations, editor });
    current.current = { scope, mode, annotations, editor };
    const opening = useRef<{ bound: Scope; id: string; outside: boolean } | undefined>(undefined);
    const mutation = useRef<string | undefined>(undefined);
    const valid = !!scope && !!bridge && !!transport;
    const tabId = scope?.tabId;
    const projectId = scope?.projectId;
    const edit = editor?.owner === owner ? editor : undefined;
    const capture = pendingByOwner.get(owner);
    const text = annotationDraftOf(owner).annotationEdit?.text ?? '';
    const serial = useRef<Promise<unknown>>(Promise.resolve());
    const knownScopes = useRef(new Map<string, Scope>());
    const activeSession = useRef<string | undefined>(undefined);
    const received = useRef(new Map<string, number>());
    const scopeKey = (bound: Pick<Scope, 'owner' | 'tabId' | 'sessionId'>) =>
        JSON.stringify([bound.owner, bound.tabId, bound.sessionId ?? null]);

    // Serialise commands so delayed cleanup cannot tear down the session which follows it.
    function command(input: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> {
        const result = serial.current.then(() => bridge!(input));
        serial.current = result.catch(() => undefined);
        return result;
    }

    /** Saved comments remain editable even when their old document can no longer show a marker. */
    async function openExisting(bound: Scope, id: string) {
        if (!transport || mutation.current || opening.current) return;
        if (pendingByOwner.has(bound.owner)) {
            toast.error({ message: 'Finish or cancel the previous comment before editing a saved marker' });
            return;
        }
        const epoch = activeSession.current;
        const attempt = { bound, id, outside: false };
        opening.current = attempt;
        try {
            await command({ type: 'editor', owner: bound.owner, tabId: bound.tabId });
            const state = await refreshAnnotationDraft(transport, bound.projectId, bound.owner);
            const fresh = state.annotations.find(annotation => annotation.id === id);
            if (!isActive(bound) || activeSession.current !== epoch) return;
            if (!fresh) {
                await command({ type: 'dismiss', owner: bound.owner, tabId: bound.tabId });
                return;
            }
            setDisplayed(state);
            setLiveAnchor(undefined);
            persistText(bound.owner, id, fresh.comment);

            warned.current = undefined;
            setWarning(0);
            setEditor({ owner: bound.owner, id });
            if (attempt.outside) replayOutside(bound, id);
        } catch {
            if (isActive(bound) && activeSession.current === epoch) {
                await command({ type: 'dismiss', owner: bound.owner, tabId: bound.tabId }).catch(() => undefined);
                toast.error({ message: 'Could not load the browser comment' });
            }
        } finally {
            if (opening.current === attempt) opening.current = undefined;
        }
    }

    useEffect(() => {
        setError('');
        setSuspended(false);
        setLiveAnchor(undefined);
        setMarkerAnchor(undefined);
        setHovered(undefined);
        setDisplayed(undefined);
        // A persisted draft is not permission to open a composer on an arbitrary page.
        setEditor(undefined);
        setPending(false);
        if (!valid) return;
        let alive = true;
        void refreshAnnotationDraft(transport!, projectId!, owner)
            .then(state => {
                if (alive) setDisplayed(state);
            })
            .catch(() => {
                if (alive) toast.error({ message: 'Could not load browser comments' });
            });
        return () => {
            alive = false;
        };
    }, [owner, projectId, valid, transport]);

    function isActive(bound: Scope): boolean {
        return (
            current.current.mode &&
            current.current.scope?.owner === bound.owner &&
            current.current.scope.tabId === bound.tabId &&
            (!bound.sessionId || bound.sessionId === activeSession.current)
        );
    }

    function replayOutside(bound: Scope, id?: string) {
        const captureId = pendingByOwner.get(bound.owner)?.id;
        setTimeout(() => {
            if (
                isActive(bound) &&
                current.current.editor?.owner === bound.owner &&
                current.current.editor.id === id &&
                (id || pendingByOwner.get(bound.owner)?.id === captureId)
            )
                void receive.current(bound, { outsideClick: true });
        }, 0);
    }

    async function receiveResult(bound: Scope, result: BrowserAnnotationResult, live = () => true) {
        const active = () => live() && isActive(bound);
        const selection = result.selection;
        if (selection) {
            // Main generates a stable ID for the committed selection.
            const key = selection.annotationId && JSON.stringify([scopeKey(bound), selection.annotationId]);
            if (key && (received.current.get(key) ?? -1) >= selection.sequence) return;
            if (key) {
                received.current.set(key, selection.sequence);
                if (received.current.size > 128) received.current.delete(received.current.keys().next().value!);
            }
            const draft = annotationDraftOf(bound.owner);
            if (selection.annotationId && draft.annotations.some(item => item.id === selection.annotationId)) return;
            const existing = pendingByOwner.get(bound.owner);
            // A delayed capture from an older activation cannot replace a later chosen area.
            if ((existing?.epoch ?? 0) > (bound.epoch ?? 0)) return;
            // A saved pin holds a particular screenshot. Do not quietly replace it
            // while the user is retrying a previous uncertain save.
            if (existing && draft.annotationCaptures?.includes(existing.id)) {
                if (active())
                    toast.error({ message: 'Finish saving or cancel the previous comment before selecting again' });
                return;
            }
            const editingSaved =
                active() && current.current.editor?.owner === bound.owner && !!current.current.editor.id;
            if (mutation.current !== bound.owner && !editingSaved && (active() || !draft.annotationEdit?.id)) {
                const item = {
                    id: selection.annotationId ?? existing?.id ?? crypto.randomUUID(),
                    selection,
                    tabId: bound.tabId,
                    epoch: bound.epoch,
                };
                // Captures already completed by the guest survive a later chat switch.
                pendingByOwner.set(bound.owner, item);
                persistText(bound.owner, undefined, draft.annotationEdit?.id ? '' : (draft.annotationEdit?.text ?? ''));
                if (active()) {
                    setError('');
                    setLiveAnchor(undefined);
                    warned.current = undefined;
                    setWarning(0);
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
        if (result.markerHover !== undefined) {
            setHovered(
                result.markerHover ? { owner: bound.owner, tabId: bound.tabId, marker: result.markerHover } : undefined
            );
        }
        if (result.suspended !== undefined) {
            setSuspended(result.suspended);
            if (result.suspended) setHovered(undefined);
        }
        if (result.outsideClick && selection) {
            replayOutside(bound);
        } else if (
            result.outsideClick &&
            opening.current?.bound.owner === bound.owner &&
            opening.current.bound.tabId === bound.tabId
        ) {
            opening.current.outside = true;
        } else if (result.outsideClick && !result.markerId && current.current.editor && !mutation.current) {
            const draft = annotationDraftOf(bound.owner);
            const editingId = current.current.editor.id;
            const value = draft.annotationEdit?.text ?? '';
            const original = editingId ? draft.annotations.find(item => item.id === editingId)?.comment : '';
            if (value !== original && warned.current !== value) {
                warned.current = value;
                setWarning(count => count + 1);
            } else {
                warned.current = undefined;
                void mutate('cancel');
            }
        }
        const message =
            result.reason === 'sensitive-surface'
                ? 'Comments are unavailable while a password field or embedded frame is visible'
                : result.reason === 'capture-too-large'
                  ? 'The screenshot is too large. Try a smaller viewport'
                  : result.reason === 'capture-changed'
                    ? 'The selected area changed. Select it again'
                    : result.reason === 'unavailable'
                      ? 'Browser comments are unavailable on this page'
                      : undefined;
        if (message) {
            if (current.current.editor?.owner === bound.owner && result.active !== false) setError(message);
            else toast.error({ message });
        }
        if (result.active === false) {
            setMode(false);
            return;
        }
        if (
            result.markerId &&
            !mutation.current &&
            current.current.annotations.some(item => item.id === result.markerId)
        ) {
            setMarkerAnchor(result.markerAnchor);
            await openExisting(bound, result.markerId);
            if (result.outsideClick) replayOutside(bound, result.markerId);
        }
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
                if (isActive(bound)) toast.error({ message: 'Could not save the comment draft' });
            });
        });
    }, [subscribe]);

    useEffect(() => {
        if (!valid || !mode) return;
        setSuspended(false);
        setError('');
        setEditor(undefined);
        setLiveAnchor(undefined);
        setMarkerAnchor(undefined);
        setHovered(undefined);
        let alive = true;
        let timer: ReturnType<typeof setTimeout>;
        let lastSequence = -1;
        const context = {
            tabId: tabId!,
            owner,
            projectId: projectId!,
            sessionId: crypto.randomUUID(),
            epoch: ++annotationSessionEpoch,
        };
        activeSession.current = context.sessionId;
        const key = scopeKey(context);
        knownScopes.current.set(key, context);
        knownScopes.current.set(scopeKey({ ...context, sessionId: undefined }), context);
        while (knownScopes.current.size > 128) knownScopes.current.delete(knownScopes.current.keys().next().value!);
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
                        toast.error({ message: 'The screenshot is too large. Try a smaller viewport' });
                        timer = setTimeout(run, 150);
                    } else if (
                        message.includes('Selection changed') ||
                        message.includes('Page changed during capture')
                    ) {
                        toast.error({ message: 'The selected area changed. Select it again' });
                        timer = setTimeout(run, 150);
                    } else {
                        toast.error({ message: 'Browser comments are unavailable on this page' });
                        setMode(false);
                    }
                }
            }
        };
        void command({ tabId: context.tabId, owner, type: 'start', sessionId: context.sessionId })
            .then(result => {
                if (!alive) return;
                if (result.active === false) {
                    toast.error({ message: 'Could not start browser comments' });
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
                    toast.error({ message: 'Could not start browser comments' });
                    setMode(false);
                }
            });
        return () => {
            alive = false;
            clearTimeout(timer);
            if (activeSession.current === context.sessionId) activeSession.current = undefined;
            void command({ tabId: context.tabId, owner, type: 'stop', sessionId: context.sessionId }).catch(
                () => undefined
            );
        };
    }, [valid, mode, tabId, owner, projectId, bridge, transport, subscribe]);

    useEffect(() => {
        if (valid && mode)
            void command({ type: 'markers', tabId: tabId!, owner, markers: [...annotations] }).catch(() => undefined);
    }, [annotations, valid, mode, tabId, owner, bridge]);

    const enabled = mode && valid;
    const hover =
        enabled && !edit && !suspended && !pending && hovered?.owner === owner && hovered.tabId === tabId
            ? hovered.marker
            : undefined;
    const hoveredComment = hover && annotations.find(item => item.id === hover.id);
    useEffect(() => {
        setPreviewId(undefined);
        setPreviewHeight(44);
        if (!hoveredComment) return;
        const timer = setTimeout(() => setPreviewId(hoveredComment.id), 220);
        return () => clearTimeout(timer);
    }, [hoveredComment?.id, owner, tabId]);
    const positionId = edit?.id ?? (capture?.tabId === tabId ? capture?.id : undefined);
    useEffect(() => {
        if (!enabled || !edit || !positionId || !tabId) return;
        let alive = true;
        let timer: ReturnType<typeof setTimeout>;
        const read = async () => {
            try {
                const result = await command({ type: 'position', tabId, owner, annotationId: positionId });
                if (alive)
                    setLiveAnchor(previous => {
                        const next = { tabId, owner, id: positionId, position: result.position };
                        return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
                    });
            } catch {
                // Keep the original capture and text; a transient position read cannot discard the draft.
            } finally {
                // Follow the live anchor at frame cadence, with only one position read in flight.
                if (alive) timer = setTimeout(read, 16);
            }
        };
        void read();
        return () => {
            alive = false;
            clearTimeout(timer);
        };
    }, [enabled, !!edit, owner, tabId, positionId, bridge]);
    const finish = (key: string, id?: string) => {
        const draft = annotationDraftOf(key);
        if (draft.annotationEdit?.id === id) setAnnotationDraft(key, { ...draft, annotationEdit: undefined });
        if (current.current.scope?.owner === key) setEditor(undefined);
    };
    async function mutate(action: 'save' | 'cancel' | 'delete') {
        const edit = current.current.editor?.owner === scope?.owner ? current.current.editor : undefined;
        if (!scope || !transport || !edit || mutation.current) return;
        const bound = scope;
        const selection = pendingByOwner.get(bound.owner);
        const snapshot = displayed;
        const submittedText = annotationDraftOf(bound.owner).annotationEdit?.text ?? text;
        const id = edit.id;
        if (action === 'save' && !submittedText.trim()) return;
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

    async function discardComments() {
        if (!scope || !transport || !displayed || edit || mutation.current || sendingDraft) return;
        const bound = scope;
        mutation.current = bound.owner;
        setPending(true);
        setMode(false);
        try {
            const next = await replaceDraftAnnotations(transport, bound.projectId, bound.owner, displayed.revision, []);
            if (current.current.scope?.owner === bound.owner) setDisplayed(next);
        } catch {
            toast.error({ message: 'Could not discard browser comments. Try again' });
            if (current.current.scope?.owner === bound.owner) {
                await refreshAnnotationDraft(transport, bound.projectId, bound.owner)
                    .then(setDisplayed)
                    .catch(() => undefined);
            }
        } finally {
            mutation.current = undefined;
            if (current.current.scope?.owner === bound.owner) setPending(false);
        }
    }

    const selected = edit?.id ? undefined : capture?.selection;
    const rect = selected?.target.kind === 'element' ? selected.target.rect : selected?.target.rects.at(-1);
    const anchor =
        edit?.id && markerAnchor
            ? markerAnchor
            : (selected?.pin ??
              (rect && selected
                  ? { x: rect.x + rect.width, y: rect.y + rect.height, viewport: selected.viewport }
                  : undefined));
    const live =
        liveAnchor?.tabId === tabId && liveAnchor?.owner === owner && liveAnchor?.id === positionId
            ? liveAnchor.position
            : undefined;
    const dock = annotationComposerDock(pageArea, live ?? anchor, editorHeight);
    const pin = live ?? anchor;
    const pinX = pageArea && pin ? pageArea.x + (pin.x / pin.viewport.width) * pageArea.width : dock.left;
    const pinY = pageArea && pin ? pageArea.y + (pin.y / pin.viewport.height) * pageArea.height : dock.top;
    const origin =
        pinX < dock.left ? 'left' : pinX > dock.left + dock.width ? 'right' : pinY < dock.top ? 'top' : 'bottom';
    const editorHidden = suspended || live === null || dock.width < 32 || dock.maxHeight < 18;
    const previewDock = annotationComposerDock(pageArea, hover?.position, previewHeight, 240, true);
    return {
        footer: valid && annotations.length > 0 && (
            <div className={styles.footerDock}>
                <AnnotationSurface
                    key={`${owner}:footer`}
                    width={Math.min(300, Math.max(180, (pageArea?.width || 324) - 24))}
                    height={44}
                    hidden={false}
                    model={{
                        footer: {
                            count: annotations.length,
                            canDiscard: !edit && !pending && !sendingDraft && !!displayed,
                        },
                        text: '',
                        editing: false,
                        pending,
                        canSave: !!sendDraft && !edit && !pending,
                        dark: document.documentElement.classList.contains('dark'),
                        maxHeight: 44,
                    }}
                    onAction={action => {
                        if (action.type === 'send' && !edit && !pending) sendDraft?.();
                        else if (action.type === 'discard') void discardComments();
                    }}
                />
            </div>
        ),
        button: bridge && (
            <>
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
                            ? 'Click to comment or drag to select. Hold Space before selecting to use the page'
                            : 'Point at elements to add comments'
                    }
                    tooltipPlacement="bottom"
                    isDisabled={pending || (!valid && !createDraft)}
                    onPress={() => {
                        if (!valid && createDraft) createDraft();
                        setEditor(undefined);
                        setMode(value => !value);
                    }}
                >
                    <Editor aria-hidden />
                </Button>
                {enabled && !edit && annotations.length > 0 && (
                    <MenuTrigger>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label="Browser comment drafts"
                            tooltip="Browser comment drafts"
                        >
                            <Comment aria-hidden />
                        </Button>
                        <Popover placement="bottom end" spacing="xs" width={280}>
                            <Menu
                                aria-label="Browser comment drafts"
                                onAction={id => {
                                    if (!scope) return;
                                    setMarkerAnchor(undefined);
                                    setLiveAnchor(undefined);
                                    void openExisting(scope, String(id));
                                }}
                            >
                                {annotations.map((item, index) => (
                                    <MenuItem
                                        key={item.id}
                                        id={item.id}
                                        text={`${index + 1}. ${item.comment.slice(0, 120)}`}
                                        description={item.page.title || item.page.url}
                                    />
                                ))}
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                )}
            </>
        ),
        preview: hoveredComment &&
            hoveredComment.id === previewId &&
            previewDock.width >= 32 &&
            previewDock.maxHeight >= 18 && (
                <div
                    className={styles.dock}
                    style={{ left: previewDock.left, top: previewDock.top, width: previewDock.width }}
                >
                    <AnnotationSurface
                        key={`${owner}:${previewId}:preview`}
                        model={{
                            preview: true,
                            text: hoveredComment.comment,
                            editing: false,
                            pending: false,
                            canSave: false,
                            dark: document.documentElement.classList.contains('dark'),
                            maxHeight: previewDock.maxHeight,
                        }}
                        width={previewDock.width}
                        height={Math.min(previewHeight, previewDock.maxHeight)}
                        hidden={false}
                        onAction={action => {
                            if (action.type === 'size') setPreviewHeight(action.height);
                        }}
                    />
                </div>
            ),
        editor: valid && enabled && edit && (
            <div className={styles.dock} style={{ left: dock.left, top: dock.top, width: dock.width }}>
                <AnnotationSurface
                    key={`${owner}:${edit.id ?? capture?.id ?? 'pending'}`}
                    width={dock.width}
                    height={Math.min(editorHeight, dock.maxHeight)}
                    hidden={editorHidden}
                    model={{
                        warning,
                        origin,
                        text,
                        editing: !!edit.id,
                        pending,
                        canSave: !!edit.id || (!!capture && annotations.length < MAX_BROWSER_COMMENTS),
                        status:
                            !edit.id && !capture
                                ? 'Select the page again to attach a screenshot to this comment'
                                : !edit.id && annotations.length >= MAX_BROWSER_COMMENTS
                                  ? 'Delete a comment before adding another'
                                  : undefined,
                        error: error || undefined,
                        dark: document.documentElement.classList.contains('dark'),
                        maxHeight: dock.maxHeight,
                    }}
                    onAction={action => {
                        if (action.type === 'size') setEditorHeight(action.height);
                        else if (action.type === 'text') {
                            warned.current = undefined;
                            try {
                                persistText(owner, edit.id, action.text);
                            } catch {
                                setError('Could not save the comment draft');
                            }
                        } else if (action.type === 'save' || action.type === 'cancel' || action.type === 'delete')
                            void mutate(action.type);
                    }}
                />
            </div>
        ),
    };
}
