import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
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
    mirrorAnnotationState,
    replaceDraftAnnotations,
    setAnnotationDraft,
    useAnnotations,
} from '../chats/composerAnnotations';
import { useDraftSender } from '../chats/composerBridge';
import { useDraftSending } from '../chats/draftSending';
import { reasonOf } from '../remote/remoteActions';
import { AnnotationSurface } from './AnnotationSurface';
import styles from './BrowserAnnotations.module.css';
import { annotationComposerDock } from './browserAnnotationDock';

import type { BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
    BrowserAnnotationSelection,
} from '../../bridge/browserAnnotation';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';

/** The browser and UI journal use owner; the daemon uses draftId in its own project. */
type DraftTarget = { projectId: ProjectId; owner: string; draftId?: string };
type Scope = DraftTarget & { tabId: string; sessionId?: string; epoch?: number };
type Bridge = (command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult>;
type Subscribe = (listener: (event: BrowserAnnotationEvent) => void) => () => void;
type Pending = { id: string; selection: BrowserAnnotationSelection; tabId: string; epoch?: number };
/** A changed selection for a saved comment, kept until Save replaces its stored evidence or Cancel drops it. */
export type Retarget = { id: string; selection: BrowserAnnotationSelection; tabId: string; pin?: string };
const pendingByOwner = new Map<string, Pending>();
const retargetByOwner = new Map<string, Retarget>();
let annotationSessionEpoch = 0;

async function refreshBrowserAnnotations(transport: Transport, { projectId, owner, draftId = owner }: DraftTarget) {
    const state = await transport.getAnnotationDraftState(projectId, draftId);
    if (state.boundChatId) throw new Error('This draft already belongs to a chat');
    return mirrorAnnotationState(owner, state, draftId);
}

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

function forgetRetarget(transport: Transport, scope: DraftTarget) {
    const change = retargetByOwner.get(scope.owner);
    retargetByOwner.delete(scope.owner);
    // An uploaded but unused screenshot is released; an unreachable daemon reclaims it later.
    if (change?.pin)
        void abandonDraftCapture(transport, scope.projectId, scope.owner, change.pin, scope.draftId).catch(
            () => undefined
        );
}

/**
 * Replace a saved comment's selection, screenshot and text in one revision-checked daemon transaction. The new
 * screenshot is held by its own capture pin until it is referenced; on refusal the stored comment and its previous
 * screenshot are untouched and the unused upload is released.
 */
export async function saveChangedAnnotation(
    transport: Transport,
    scope: DraftTarget,
    displayed: AnnotationDraftState,
    change: Retarget,
    comment: string
): Promise<AnnotationDraftState> {
    const { owner, projectId, draftId = owner } = scope;
    const stored = displayed.annotations.find(item => item.id === change.id);
    if (!stored) throw new Error('The comment was removed');
    // A retry after an uncertain reply reuses the pin, so the daemon verifies it holds the same image.
    const pin = (change.pin ??= crypto.randomUUID());
    await acquireDraftCapture(transport, projectId, owner, pin, draftId);
    const image =
        (await transport.getAnnotationCapture(projectId, draftId, pin)) ??
        (await uploadDraftCapture(transport, projectId, owner, pin, selectionFile(change.selection.image), draftId));
    const replaced = browserAnnotationSchema.parse({
        ...stored,
        comment: comment.trim(),
        page: change.selection.page,
        viewport: change.selection.viewport,
        target: change.selection.target,
        screenshotId: image.id,
    });
    let state: AnnotationDraftState;
    try {
        state = await replaceDraftAnnotations(
            transport,
            projectId,
            owner,
            displayed.revision,
            displayed.annotations.map(item => (item.id === change.id ? replaced : item)),
            draftId
        );
    } catch (error) {
        // The daemon may have applied the replacement and lost the reply. Only an unreferenced upload is released.
        const fresh = await refreshBrowserAnnotations(transport, scope).catch(() => undefined);
        if (!fresh?.annotations.some(item => item.id === change.id && item.screenshotId === image.id)) {
            if (fresh)
                await abandonDraftCapture(transport, projectId, owner, pin, draftId).then(
                    () => {
                        change.pin = undefined;
                    },
                    () => undefined
                );
            throw error;
        }
        state = fresh;
    }
    // The daemon already deactivated the referenced pin; releasing it only clears the local journal.
    await transport.releaseAnnotationCapture(projectId, draftId, pin).then(
        () => {
            const draft = annotationDraftOf(owner);
            setAnnotationDraft(owner, {
                ...draft,
                annotationCaptures: draft.annotationCaptures?.filter(id => id !== pin),
            });
        },
        () => undefined
    );
    return state;
}

/** All durable mutations retain the scope and revision of the editor which initiated them. */
export async function saveNewAnnotation(transport: Transport, scope: Scope, pending: Pending, comment: string) {
    const { owner, projectId, draftId = owner } = scope;
    const { id, selection } = pending;
    // The previous request may have saved and released the pin but lost its reply.
    // Check the authoritative collection before trying to reacquire a tombstoned pin.
    const prior = (await refreshBrowserAnnotations(transport, scope)).annotations.find(item => item.id === id);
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
        await transport.releaseAnnotationCapture(projectId, draftId, id);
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
    await acquireDraftCapture(transport, projectId, owner, id, draftId);
    const image =
        (await transport.getAnnotationCapture(projectId, draftId, id)) ??
        (await uploadDraftCapture(transport, projectId, owner, id, selectionFile(selection.image), draftId));
    const annotation: BrowserAnnotation = {
        version: 1,
        id,
        owner: { projectId, draftId },
        comment: comment.trim(),
        page: selection.page,
        viewport: selection.viewport,
        target: selection.target,
        screenshotId: image.id,
    };
    if (!(await associateDraftCapture(transport, projectId, owner, id, image, annotation, draftId)))
        throw new Error('Could not save the comment');
    if (annotationDraftOf(owner).annotations.some(item => item.id === annotation.id))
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
    const [boundDraft, setBoundDraft] = useState<string>();
    // Pending and changed selections live outside React state; this re-renders after they change.
    const [, setSelectionVersion] = useState(0);
    const current = useRef({ scope, mode, annotations, editor });
    current.current = { scope, mode, annotations, editor };
    const opening = useRef<{ bound: Scope; id: string; outside: boolean } | undefined>(undefined);
    const mutation = useRef<string | undefined>(undefined);
    // A handle released just before Save may still be capturing; Save waits for it to arrive and be accepted.
    const accepting = useRef<Promise<unknown>>(Promise.resolve());
    const settling = useRef(false);
    const tabId = scope?.tabId;
    const projectId = scope?.projectId;
    const draftId = scope?.draftId;
    const targetKey = JSON.stringify([projectId, draftId ?? owner]);
    const valid = !!scope && !!bridge && !!transport && boundDraft !== targetKey;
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
            toast.error({
                message: m.desktop_connections_finish_or_cancel_the_previous_comment_before_editing_a_saved_marker(),
            });
            return;
        }
        const epoch = activeSession.current;
        const attempt = { bound, id, outside: false };
        opening.current = attempt;
        // A changed selection left from an earlier, interrupted edit is not part of this one.
        forgetRetarget(transport, bound);
        try {
            await command({ type: 'editor', owner: bound.owner, tabId: bound.tabId, annotationId: id });
            const state = await refreshBrowserAnnotations(transport, bound);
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
                toast.error({ message: m.desktop_connections_could_not_load_the_browser_comment() });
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
        void transport!
            .getAnnotationDraftState(projectId!, draftId ?? owner)
            .then(state => {
                if (!alive) return;
                if (state.boundChatId) {
                    setBoundDraft(targetKey);
                    setMode(false);
                } else setDisplayed(mirrorAnnotationState(owner, state, draftId));
            })
            .catch(() => {
                if (alive) toast.error({ message: m.desktop_connections_could_not_load_browser_comments() });
            });
        return () => {
            alive = false;
        };
    }, [owner, draftId, projectId, targetKey, valid, transport]);

    function isActive(bound: Scope): boolean {
        return (
            current.current.mode &&
            current.current.scope?.owner === bound.owner &&
            current.current.scope.projectId === bound.projectId &&
            current.current.scope.draftId === bound.draftId &&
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

    /**
     * A dragged handle changed the open comment's selection. Accept it only for that same editor; otherwise
     * return the page to the selection the editor still holds, so the outline never disagrees with Save.
     */
    async function acceptRetarget(bound: Scope, selection: BrowserAnnotationSelection, active: () => boolean) {
        const id = selection.annotationId;
        const edit = current.current.editor;
        if (!active() || edit?.owner !== bound.owner) return;
        const pendingItem = pendingByOwner.get(bound.owner);
        const accepted = edit.id
            ? retargetByOwner.get(bound.owner)?.id === edit.id
                ? retargetByOwner.get(bound.owner)?.selection.sequence
                : undefined
            : pendingItem?.selection.sequence;
        const refuse = () =>
            command({
                type: 'select',
                owner: bound.owner,
                tabId: bound.tabId,
                ...(accepted ? { sequence: accepted } : {}),
            }).catch(() => undefined);
        if (!id || mutation.current === bound.owner || (edit.id ? edit.id !== id : pendingItem?.id !== id)) {
            await refuse();
            return;
        }
        if (!edit.id) {
            // The capture pin of a save in progress names the earlier screenshot.
            if (!pendingItem || annotationDraftOf(bound.owner).annotationCaptures?.includes(id)) {
                toast.error({
                    message:
                        m.desktop_connections_finish_saving_or_cancel_the_previous_comment_before_selecting_again(),
                });
                await refuse();
                return;
            }
            const bindOk = await command({
                type: 'bind',
                owner: bound.owner,
                tabId: bound.tabId,
                annotationId: id,
                sequence: selection.sequence,
            }).then(
                () => true,
                () => false
            );
            if (!bindOk || pendingByOwner.get(bound.owner) !== pendingItem) {
                await refuse();
                return;
            }
            pendingByOwner.set(bound.owner, { ...pendingItem, selection });
        } else {
            const prior = retargetByOwner.get(bound.owner);
            if (prior?.pin) forgetRetarget(transport!, bound);
            retargetByOwner.set(bound.owner, { id, selection, tabId: bound.tabId });
        }
        warned.current = undefined;
        setError('');
        setSelectionVersion(value => value + 1);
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
            if (selection.retarget) {
                const work = acceptRetarget(bound, selection, active);
                accepting.current = work.catch(() => undefined);
                await work;
            } else if (
                selection.annotationId &&
                annotationDraftOf(bound.owner).annotations.some(item => item.id === selection.annotationId)
            )
                return;
        }
        if (selection && !selection.retarget) {
            const draft = annotationDraftOf(bound.owner);
            const existing = pendingByOwner.get(bound.owner);
            // A delayed capture from an older activation cannot replace a later chosen area.
            if ((existing?.epoch ?? 0) > (bound.epoch ?? 0)) return;
            // A saved pin holds a particular screenshot. Do not quietly replace it
            // while the user is retrying a previous uncertain save.
            if (existing && draft.annotationCaptures?.includes(existing.id)) {
                if (active())
                    toast.error({
                        message:
                            m.desktop_connections_finish_saving_or_cancel_the_previous_comment_before_selecting_again(),
                    });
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
            replayOutside(bound, selection.retarget ? current.current.editor?.id : undefined);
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
            // A changed selection of a saved comment is an unsaved change, like its text.
            const moved = !!editingId && retargetByOwner.get(bound.owner)?.id === editingId;
            if ((value !== original || moved) && warned.current !== value) {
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
                    : result.reason === 'retarget-failed'
                      ? 'Could not change the selection. The previous one is kept'
                      : result.reason === 'unavailable'
                        ? 'Browser comments are unavailable on this page'
                        : undefined;
        if (message) {
            if (current.current.editor?.owner === bound.owner && result.active !== false) setError(message);
            else toast.error({ message: reasonOf(message) });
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
                if (isActive(bound)) toast.error({ message: m.desktop_connections_could_not_save_the_comment_draft() });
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
            draftId,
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
                        toast.error({
                            message: m.desktop_connections_the_screenshot_is_too_large_try_a_smaller_viewport(),
                        });
                        timer = setTimeout(run, 150);
                    } else if (
                        message.includes('Selection changed') ||
                        message.includes('Page changed during capture')
                    ) {
                        toast.error({ message: m.desktop_connections_the_selected_area_changed_select_it_again() });
                        timer = setTimeout(run, 150);
                    } else {
                        toast.error({ message: m.desktop_connections_browser_comments_are_unavailable_on_this_page() });
                        setMode(false);
                    }
                }
            }
        };
        void command({ tabId: context.tabId, owner, type: 'start', sessionId: context.sessionId })
            .then(result => {
                if (!alive) return;
                if (result.active === false) {
                    toast.error({ message: m.desktop_connections_could_not_start_browser_comments() });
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
                    toast.error({ message: m.desktop_connections_could_not_start_browser_comments() });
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
    }, [valid, mode, tabId, owner, draftId, projectId, bridge, transport, subscribe]);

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
        if (action === 'save') {
            const open = current.current.editor?.owner === scope?.owner ? current.current.editor : undefined;
            if (!scope || !open || mutation.current || settling.current) return;
            settling.current = true;
            try {
                // Main publishes a capture before it answers a later command, so this drains a pending retarget.
                const id = open.id ?? pendingByOwner.get(scope.owner)?.id;
                if (id)
                    await command({ type: 'position', owner: scope.owner, tabId: scope.tabId, annotationId: id }).catch(
                        () => undefined
                    );
                await accepting.current;
            } finally {
                settling.current = false;
            }
            if (current.current.scope?.owner !== scope.owner || current.current.editor !== open) return;
        }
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
                    const change = retargetByOwner.get(bound.owner);
                    if (change?.id === id) {
                        const state = await saveChangedAnnotation(transport, bound, snapshot, change, submittedText);
                        retargetByOwner.delete(bound.owner);
                        // The live marker follows the saved selection rather than the stored one it replaced.
                        if (
                            current.current.scope?.owner === bound.owner &&
                            current.current.scope.tabId === change.tabId &&
                            current.current.mode
                        )
                            await command({
                                type: 'markers',
                                owner: bound.owner,
                                tabId: change.tabId,
                                markers: [...state.annotations],
                                sequence: change.selection.sequence,
                                annotationId: id,
                            }).catch(() => undefined);
                    } else
                        await replaceDraftAnnotations(
                            transport,
                            bound.projectId,
                            bound.owner,
                            snapshot.revision,
                            snapshot.annotations.map(item =>
                                item.id === id ? { ...item, comment: submittedText.trim() } : item
                            ),
                            bound.draftId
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
                await deleteDraftAnnotation(transport, bound.projectId, bound.owner, snapshot, id, bound.draftId);
                forgetRetarget(transport, bound);
            } else if (id) {
                // Cancel keeps the stored selection and screenshot; the guest returns to them on dismiss.
                forgetRetarget(transport, bound);
            } else if (!id && selection) {
                if (annotationDraftOf(bound.owner).annotationCaptures?.includes(selection.id))
                    await abandonDraftCapture(transport, bound.projectId, bound.owner, selection.id, bound.draftId);
                pendingByOwner.delete(bound.owner);
            }
            if (
                current.current.scope?.owner === bound.owner &&
                current.current.scope.tabId === bound.tabId &&
                current.current.mode
            )
                await command({ type: 'dismiss', owner: bound.owner, tabId: bound.tabId }).catch(() => undefined);
            finish(bound.owner, id);
            const next = await refreshBrowserAnnotations(transport, bound);
            if (current.current.scope?.owner === bound.owner) setDisplayed(next);
        } catch {
            toast.error({
                message: m.desktop_connections_could_not_update_browser_comment_your_draft_is_still_available(),
            });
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
            const next = await replaceDraftAnnotations(
                transport,
                bound.projectId,
                bound.owner,
                displayed.revision,
                [],
                bound.draftId
            );
            if (current.current.scope?.owner === bound.owner) setDisplayed(next);
        } catch {
            toast.error({ message: m.desktop_connections_could_not_discard_browser_comments_try_again() });
            if (current.current.scope?.owner === bound.owner) {
                await refreshBrowserAnnotations(transport, bound)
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
                    aria-label={m.desktop_connections_browser_comments()}
                    aria-pressed={enabled}
                    tooltip={
                        enabled
                            ? m.desktop_connections_click_to_comment_or_drag_to_select_hold_space_before_selecting_to_use_the_page()
                            : m.desktop_connections_point_at_elements_to_add_comments()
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
                            aria-label={m.desktop_connections_browser_comment_drafts()}
                            tooltip={m.desktop_connections_browser_comment_drafts()}
                        >
                            <Comment aria-hidden />
                        </Button>
                        <Popover placement="bottom end" spacing="xs" width={280}>
                            <Menu
                                aria-label={m.desktop_connections_browser_comment_drafts()}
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
                                ? m.desktop_connections_select_the_page_again_to_attach_a_screenshot_to_this_comment()
                                : !edit.id && annotations.length >= MAX_BROWSER_COMMENTS
                                  ? m.desktop_connections_delete_a_comment_before_adding_another()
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
