import { docMentions, patchMentionInDoc, removeMentionsByIds, upsertMentionInDoc } from '@clowdy/components/RichInput';
import { browserAnnotationSchema, MAX_BROWSER_COMMENT_CHARS, MAX_BROWSER_COMMENTS } from '@clowdy/protocol';
import { useSyncExternalStore } from 'react';

import { browserStorage, readStored } from '../../stores/storage';
import { draftOf, saveDraft, syncDraft } from './composerDrafts';
import { saveDraftStorage } from './draftStorage';
import { existingChatKey, existingState, transitionExisting } from './existingChatJournal';

import type { ComposerDoc } from '@clowdy/components/RichInput';
import type { BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';

export type AnnotationEdit = { id?: string; text: string };
type AnnotationDraft = {
    annotations: readonly BrowserAnnotation[];
    annotationEdit?: AnnotationEdit;
    annotationCaptures?: readonly string[];
};
type Access = {
    readDoc?: (id: string) => ComposerDoc | undefined;
    writeDoc?: (id: string, doc: ComposerDoc) => void;
    read: (id: string) => AnnotationDraft | undefined;
    write: (id: string, draft: AnnotationDraft) => boolean;
};
const projects = new Map<string, Access>();
const empty: readonly BrowserAnnotation[] = [];
const listeners = new Set<() => void>();
let revision = 0;
const redirectKey = (key: string) => `clowdy:annotation-draft-redirect:${key}`;
function redirect(key: string): string {
    const saved = readStored(browserStorage(), redirectKey(key));
    return typeof saved === 'string' ? saved : key;
}
/** Persist before removing a new-chat draft so a delayed capture still reaches its chat. */
export function redirectAnnotations(key: string, chatId: string): boolean {
    return saveDraftStorage(browserStorage(), redirectKey(key), chatId);
}

export function registerNewChatAnnotations(project: string, access: Access): void {
    projects.set(project, access);
}
function target(key: string): { access: Access; id: string } | undefined {
    const prefix = '@new-chat:';
    const separator = key.lastIndexOf(':');
    if (!key.startsWith(prefix) || separator <= prefix.length || separator === key.length - 1) return undefined;
    const access = projects.get(key.slice(prefix.length, separator));
    return access ? { access, id: key.slice(separator + 1) } : undefined;
}
function changed() {
    revision++;
    listeners.forEach(listener => listener());
}
export function subscribeAnnotations(listener: () => void): () => void {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
export function useAnnotations(key: string): readonly BrowserAnnotation[] {
    useSyncExternalStore(subscribeAnnotations, () => revision);
    return annotationsOf(key);
}
export function annotationDraftOf(key: string): AnnotationDraft {
    key = redirect(key);
    if (existingChatKey(key)) {
        const state = existingState(key);
        return {
            annotations: state.annotations ?? empty,
            annotationEdit: state.annotationEdit,
            annotationCaptures: state.annotationCaptures,
        };
    }
    const found = target(key);
    return (found && found.access.read(found.id)) ?? { annotations: empty };
}
export function annotationsOf(key: string): readonly BrowserAnnotation[] {
    return annotationDraftOf(key).annotations;
}
/** The key is captured by the operation that began the edit or capture, never read from active navigation later. */
export function setAnnotationDraft(key: string, draft: AnnotationDraft): boolean {
    const original = key;
    key = redirect(key);
    if (draft.annotationCaptures === undefined)
        draft = { ...draft, annotationCaptures: annotationDraftOf(key).annotationCaptures };
    if (key !== original)
        draft = {
            ...draft,
            annotations: draft.annotations.map(item => ({ ...item, owner: { ...item.owner, draftId: key } })),
        };
    if (
        draft.annotations.length > MAX_BROWSER_COMMENTS ||
        new Set(draft.annotations.map(item => item.id)).size !== draft.annotations.length ||
        draft.annotations.some(
            item => item.owner.draftId !== key || !browserAnnotationSchema.safeParse(item).success
        ) ||
        (draft.annotationEdit && draft.annotationEdit.text.length > MAX_BROWSER_COMMENT_CHARS)
    )
        return false;
    draft = structuredClone(draft);
    const saved = existingChatKey(key)
        ? transitionExisting(key, { ...existingState(key), ...draft })
        : (() => {
              const found = target(key);
              return found ? found.access.write(found.id, draft) : false;
          })();
    if (saved) changed();
    return saved;
}
/** Apply a capture to its originating draft, including after a new chat is created. */
export function upsertAnnotation(key: string, annotation: BrowserAnnotation): boolean {
    const current = annotationDraftOf(key);
    return setAnnotationDraft(key, {
        ...current,
        annotations: [...current.annotations.filter(item => item.id !== annotation.id), annotation],
    });
}
export function setAnnotations(key: string, annotations: readonly BrowserAnnotation[]): boolean {
    return setAnnotationDraft(key, { ...annotationDraftOf(key), annotations });
}
/** Acquire before capture starts and release only after its result is durably saved or cancelled. */
export function beginAnnotationCapture(key: string, captureId: string): boolean {
    const draft = annotationDraftOf(key);
    if (!captureId || draft.annotationCaptures?.includes(captureId)) return false;
    return setAnnotationDraft(key, { ...draft, annotationCaptures: [...(draft.annotationCaptures ?? []), captureId] });
}
/** Refresh subscribers after an atomic journal transition. */
export function syncAnnotations(): void {
    changed();
}

const referenceListeners = new Set<(key: string, doc: ComposerDoc) => void>();
export function subscribeAnnotationReferences(listener: (key: string, doc: ComposerDoc) => void) {
    referenceListeners.add(listener);
    return () => void referenceListeners.delete(listener);
}

function referenceDoc(key: string): ComposerDoc {
    const found = target(key);
    return found?.access.readDoc?.(found.id) ?? draftOf(key);
}

function updateReferences(key: string, update: (doc: ComposerDoc) => ComposerDoc) {
    key = redirect(key);
    const found = target(key);
    const doc = referenceDoc(key);
    const next = update(doc);
    if (next === doc) return;
    if (found) {
        found.access.writeDoc?.(found.id, next);
        syncDraft(key, next);
    } else saveDraft(key, next);
    referenceListeners.forEach(listener => listener(key, next));
}

export function addAnnotationReference(key: string, annotation: BrowserAnnotation) {
    const index = annotationsOf(key).findIndex(item => item.id === annotation.id);
    if (index < 0) return;
    updateReferences(key, doc => {
        const id = 'annotation:' + annotation.id;
        if (docMentions(doc).some(item => item.id === id)) return doc;
        return upsertMentionInDoc(doc, {
            id,
            kind: 'annotation',
            label: 'Comment ' + (index + 1),
            trigger: '',
            data: { title: annotation.comment },
        });
    });
}

/** Carry only still-present references for comments captured while the first message was in flight. */
export function moveAnnotationReferences(from: string, to: string) {
    const remaining = annotationsOf(to);
    const refs = docMentions(referenceDoc(from)).filter(
        mention => mention.kind === 'annotation' && remaining.some(comment => mention.id === 'annotation:' + comment.id)
    );
    updateReferences(to, doc => {
        let next = doc;
        for (const mention of refs) {
            if (!docMentions(next).some(existing => existing.id === mention.id))
                next = upsertMentionInDoc(next, mention);
        }
        return reconcileAnnotationReferences(next, remaining);
    });
}

/** Reconcile only references already present in the document, never recreate a chip removed by the user. */
export function reconcileAnnotationReferences(
    doc: ComposerDoc,
    annotations: readonly BrowserAnnotation[]
): ComposerDoc {
    const mentions = docMentions(doc).filter(item => item.kind === 'annotation');
    const stale = mentions.filter(mention => !annotations.some(item => mention.id === 'annotation:' + item.id));
    let next = stale.length
        ? removeMentionsByIds(
              doc,
              stale.map(item => item.id)
          )
        : doc;
    for (const mention of mentions) {
        const index = annotations.findIndex(item => mention.id === 'annotation:' + item.id);
        if (index < 0) continue;
        const label = 'Comment ' + (index + 1);
        const title = annotations[index]!.comment;
        if (mention.label !== label || (mention.data as { title?: unknown } | undefined)?.title !== title)
            next = patchMentionInDoc(next, { ...mention, label, data: { title } });
    }
    return next;
}

/** The local journal mirrors the daemon collection; comment-edit text and pending pins stay local. */
const lastKnown = new Map<string, AnnotationDraftState>();
/** Ignore an older asynchronous response from the same draft, including after a chat switch. */
export function mirrorAnnotationState(key: string, state: AnnotationDraftState, draftId = key): AnnotationDraftState {
    const resolved = redirect(key);
    if (state.boundChatId && state.boundChatId !== resolved) return state;
    // Revisions from a prior device cannot order responses from the current device.
    const scope = JSON.stringify([resolved, resolved === key ? draftId : resolved]);
    const previous = lastKnown.get(scope);
    if (previous && previous.revision > state.revision) return previous;
    const annotations = state.annotations.map(item => ({ ...item, owner: { ...item.owner, draftId: resolved } }));
    const local = annotationDraftOf(resolved);
    if (
        JSON.stringify(local.annotations) !== JSON.stringify(annotations) &&
        !setAnnotationDraft(resolved, { ...local, annotations })
    )
        throw new Error('Could not save browser comments');
    updateReferences(resolved, doc => reconcileAnnotationReferences(doc, annotations));
    lastKnown.set(scope, state);
    return state;
}

export async function refreshAnnotationDraft(
    transport: Pick<Transport, 'getAnnotationDraftState'>,
    projectId: ProjectId,
    key: string,
    draftId = key
): Promise<AnnotationDraftState> {
    const state = await transport.getAnnotationDraftState(projectId, draftId);
    return mirrorAnnotationState(key, state, draftId);
}

/** Mutations are based on the revision the editor actually displayed, never an implicit rebase. */
export async function replaceDraftAnnotations(
    transport: Pick<Transport, 'replaceAnnotationDraftState'>,
    projectId: ProjectId,
    key: string,
    revision: number,
    annotations: BrowserAnnotation[],
    draftId = key
): Promise<AnnotationDraftState> {
    const state = await transport.replaceAnnotationDraftState(projectId, draftId, {
        revision,
        annotations: annotations.map(item =>
            item.owner.projectId === projectId && item.owner.draftId === key && key !== draftId
                ? { ...item, owner: { projectId, draftId } }
                : item
        ),
    });
    return mirrorAnnotationState(key, state, draftId);
}

/** Deleting a comment must use the revision displayed by the editor. */
export function deleteDraftAnnotation(
    transport: Pick<Transport, 'replaceAnnotationDraftState'>,
    projectId: ProjectId,
    key: string,
    displayed: AnnotationDraftState,
    id: string,
    draftId = key
): Promise<AnnotationDraftState> {
    return replaceDraftAnnotations(
        transport,
        projectId,
        key,
        displayed.revision,
        displayed.annotations.filter(item => item.id !== id),
        draftId
    );
}
