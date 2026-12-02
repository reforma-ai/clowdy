import { useSyncExternalStore } from 'react';

import { browserStorage, readStored, removeStored, writeStored } from '../../stores/storage';

/**
 * The create and send ids for one folder's GitHub setup. They outlive the sidebar control: a lost answer is retried with the
 * same `requestId`, which the daemon answers again without creating a second chat or a second message. Only ids are stored.
 */
interface Attempt {
    createId: string;
    sendId: string;
    chatId?: string;
    running: boolean;
    failure?: string;
}

const PREFIX = 'clowdy:github-setup:';
const attempts = new Map<string, Attempt>();
const listeners = new Set<() => void>();

export function githubSetupKey(projectId: string, folderId: string): string {
    return `${projectId}/${folderId}`;
}

function storageKey(key: string): string {
    return `${PREFIX}${key}`;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

function emit(): void {
    for (const listener of listeners) listener();
}

function idsOf(value: unknown): Pick<Attempt, 'createId' | 'sendId' | 'chatId'> | undefined {
    if (!value || typeof value !== 'object') return undefined;

    const record = value as Record<string, unknown>;

    if (typeof record.createId !== 'string' || record.createId === '') return undefined;
    if (typeof record.sendId !== 'string' || record.sendId === '') return undefined;
    if (record.chatId !== undefined && (typeof record.chatId !== 'string' || record.chatId === '')) return undefined;

    return {
        createId: record.createId,
        sendId: record.sendId,
        ...(typeof record.chatId === 'string' && { chatId: record.chatId }),
    };
}

function read(key: string): Pick<Attempt, 'createId' | 'sendId' | 'chatId'> | undefined {
    return idsOf(readStored(browserStorage(), storageKey(key)));
}

function write(key: string, attempt: Attempt): void {
    writeStored(browserStorage(), storageKey(key), {
        createId: attempt.createId,
        sendId: attempt.sendId,
        ...(attempt.chatId && { chatId: attempt.chatId }),
    });
}

function publish(key: string, attempt: Attempt): void {
    attempts.set(key, attempt);
    emit();
}

export function useGitHubSetupAttempt(key: string): Attempt | undefined {
    return useSyncExternalStore(subscribe, () => attempts.get(key));
}

/** Starts an attempt, or refuses while one is already in flight. A stored attempt is continued. */
export function claimGitHubSetup(key: string): Attempt | undefined {
    const current = attempts.get(key);

    if (current?.running) return undefined;

    const base = current ?? read(key) ?? { createId: crypto.randomUUID(), sendId: crypto.randomUUID() };
    const next: Attempt = {
        createId: base.createId,
        sendId: base.sendId,
        ...(base.chatId && { chatId: base.chatId }),
        running: true,
    };

    publish(key, next);
    write(key, next);

    return next;
}

/** Remembers a new id or the chat before the next command, so a reload retries that command. */
export function saveGitHubSetup(
    key: string,
    patch: Partial<Pick<Attempt, 'createId' | 'sendId' | 'chatId'>>
): Attempt | undefined {
    const current = attempts.get(key);

    if (!current) return undefined;

    const next: Attempt = { ...current, ...patch, running: true, failure: undefined };

    publish(key, next);
    write(key, next);

    return next;
}

export function failGitHubSetup(key: string, failure: string): void {
    const current = attempts.get(key);

    if (!current) return;

    publish(key, { ...current, running: false, failure });
}

export function finishGitHubSetup(key: string): void {
    attempts.delete(key);
    removeStored(browserStorage(), storageKey(key));
    emit();
}

/** Drops memory and storage. Tests use it so one case cannot continue the last. */
export function resetGitHubSetupAttempts(): void {
    attempts.clear();

    if (typeof localStorage !== 'undefined') {
        const names: string[] = [];

        for (let index = 0; index < localStorage.length; index++) {
            const name = localStorage.key(index);

            if (name?.startsWith(PREFIX)) names.push(name);
        }

        const storage = browserStorage();

        for (const name of names) storage?.removeItem?.(name);
    }

    emit();
}

/** Drops the in-memory attempt and leaves storage, as a reload does. */
export function forgetGitHubSetupMemory(): void {
    attempts.clear();
    emit();
}
