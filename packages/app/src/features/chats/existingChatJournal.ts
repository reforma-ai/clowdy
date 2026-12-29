import { type ComposerDoc, emptyComposerDoc } from '@clowdy/components/RichInput';
import { isValidSyncedComposerDoc, syncedComposerDocHasContent } from '@clowdy/protocol';

import { browserStorage, readStored } from '../../stores/storage';
import { saveDraftStorage } from './draftStorage';

import type { BrowserAnnotation, Command, QueuedMessage, QueuedMessageMode } from '@clowdy/protocol';
import type { ReplyMessage } from '../../stream/MessageActions';
import type { DraftFile } from './composerFiles';
import type { ModelChoice } from './modelSelection';

type Send = Extract<Command, { type: 'chat.send' }>;
/** Where a queued message stood when the person took it out to edit it: its kind, and every message before it (a steer its turn did not take becomes a next turn). */
export interface QueuePlace {
    mode: QueuedMessageMode;
    after: readonly string[];
}
export interface PendingSend {
    command: Send;
    doc: ComposerDoc;
    files: readonly DraftFile[];
    annotations?: readonly BrowserAnnotation[];
    reply?: ReplyMessage;
    queuePlace?: QueuePlace;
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
    pendingQueueEdit?: {
        command: Extract<Command, { type: 'chat.removeQueued' }>;
        item: QueuedMessage;
        place?: QueuePlace;
    };
    /** The draft was a queued message: sending it puts it back in its place. */
    queuePlace?: QueuePlace;
    reply?: ReplyMessage;
}
const states = new Map<string, State>();
const EXISTING_PREFIX = 'clowdy:existing-composer:';
const LEGACY_DRAFT_PREFIX = 'clowdy:composer-draft:';
const LEGACY_FILES_PREFIX = 'clowdy:composer-files:';
const storageKey = (key: string) => `${EXISTING_PREFIX}${key}`;
export const existingChatKey = (key: string) =>
    key.startsWith('question:') || (!key.startsWith('@') && !key.includes(':'));

function storageKeys(): string[] {
    const storage = browserStorage();
    if (!storage || typeof (storage as Storage).length !== 'number' || typeof (storage as Storage).key !== 'function') {
        return [];
    }
    const native = storage as Storage;
    const keys: string[] = [];
    for (let i = 0; i < native.length; i++) {
        const key = native.key(i);
        if (key) keys.push(key);
    }
    return keys;
}

/** Lists every known existing-chat or `question:*` draft key held in memory or `localStorage`. */
export function listExistingDraftKeys(): string[] {
    const found = new Set<string>();
    for (const key of states.keys()) {
        if (existingChatKey(key)) found.add(key);
    }
    for (const rawKey of storageKeys()) {
        let draftKey: string | undefined;
        if (rawKey.startsWith(EXISTING_PREFIX)) draftKey = rawKey.slice(EXISTING_PREFIX.length);
        else if (rawKey.startsWith(LEGACY_DRAFT_PREFIX)) draftKey = rawKey.slice(LEGACY_DRAFT_PREFIX.length);
        else if (rawKey.startsWith(LEGACY_FILES_PREFIX)) draftKey = rawKey.slice(LEGACY_FILES_PREFIX.length);
        if (draftKey && existingChatKey(draftKey)) found.add(draftKey);
    }
    return [...found];
}

/** Whether `chatId` has any non-empty `ask_user` (`question:<chatId>:*`) draft locally. */
export function hasQuestionDraftForChat(chatId: string): boolean {
    const prefix = `question:${chatId}:`;
    const candidateKeys = new Set<string>();
    for (const key of states.keys()) {
        if (key.startsWith(prefix)) candidateKeys.add(key);
    }
    for (const rawKey of storageKeys()) {
        if (rawKey.startsWith(`${EXISTING_PREFIX}${prefix}`)) {
            candidateKeys.add(rawKey.slice(EXISTING_PREFIX.length));
        } else if (rawKey.startsWith(`${LEGACY_DRAFT_PREFIX}${prefix}`)) {
            candidateKeys.add(rawKey.slice(LEGACY_DRAFT_PREFIX.length));
        } else if (rawKey.startsWith(`${LEGACY_FILES_PREFIX}${prefix}`)) {
            candidateKeys.add(rawKey.slice(LEGACY_FILES_PREFIX.length));
        }
    }
    for (const key of candidateKeys) {
        const state = existingState(key);
        if (
            (isValidSyncedComposerDoc(state.doc) && syncedComposerDocHasContent(state.doc)) ||
            state.files.length > 0 ||
            state.reply !== undefined
        ) {
            return true;
        }
    }
    return false;
}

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
