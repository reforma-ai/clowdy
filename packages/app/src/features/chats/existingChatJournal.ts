import { type ComposerDoc, emptyComposerDoc } from '@clowdy/components/RichInput';

import { browserStorage, readStored } from '../../stores/storage';
import { saveDraftStorage } from './draftStorage';

import type { BrowserAnnotation, Command, QueuedMessage } from '@clowdy/protocol';
import type { ReplyMessage } from '../../stream/MessageActions';
import type { DraftFile } from './composerFiles';
import type { ModelChoice } from './modelSelection';

type Send = Extract<Command, { type: 'chat.send' }>;
export interface PendingSend {
    command: Send;
    doc: ComposerDoc;
    files: readonly DraftFile[];
    annotations?: readonly BrowserAnnotation[];
    reply?: ReplyMessage;
}
interface State {
    doc: ComposerDoc;
    files: readonly DraftFile[];
    annotations?: readonly BrowserAnnotation[];
    annotationEdit?: { id?: string; text: string };
    annotationCaptures?: readonly string[];
    pending?: PendingSend;
    /** A cross-provider model choice to apply with the next message from this draft. */
    sessionHandoff?: { from: string; choice: ModelChoice };
    pendingQueueEdit?: { command: Extract<Command, { type: 'chat.removeQueued' }>; item: QueuedMessage };
    reply?: ReplyMessage;
}
const states = new Map<string, State>();
const storageKey = (key: string) => `clowdy:existing-composer:${key}`;
export const existingChatKey = (key: string) =>
    key.startsWith('question:') || (!key.startsWith('@') && !key.includes(':'));

function serialFiles(files: readonly DraftFile[]) {
    return files.map(({ key, name, mediaType, size, attachment, status, error, sent }) => ({
        key,
        name,
        mediaType,
        size,
        attachment,
        status,
        error,
        sent,
    }));
}

export function existingState(key: string): State {
    const cached = states.get(key);
    if (cached) return cached;
    const storage = browserStorage();
    const stored = readStored(storage, storageKey(key)) as State | undefined;
    const legacyFiles = readStored(storage, `clowdy:composer-files:${key}`);
    const state =
        stored?.doc && Array.isArray(stored.files)
            ? stored
            : {
                  doc:
                      (readStored(storage, `clowdy:composer-draft:${key}`) as ComposerDoc | undefined) ??
                      emptyComposerDoc(),
                  files: Array.isArray(legacyFiles) ? (legacyFiles as DraftFile[]) : [],
              };
    states.set(key, state);
    return state;
}

function write(key: string, state: State): boolean {
    return saveDraftStorage(browserStorage(), storageKey(key), {
        ...state,
        files: serialFiles(state.files),
        ...(state.pending && { pending: { ...state.pending, files: serialFiles(state.pending.files) } }),
    });
}

/** Ordinary edits remain usable in memory if storage is unavailable. */
export function updateExisting(key: string, patch: Partial<State>): boolean {
    const next = { ...existingState(key), ...patch };
    states.set(key, next);
    return write(key, next);
}

/** Send transitions only take effect after the whole state is durable. */
export function transitionExisting(key: string, state: State): boolean {
    if (!write(key, state)) return false;
    states.set(key, state);
    return true;
}
