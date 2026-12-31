import { useSyncExternalStore } from 'react';

export function pendingDraftSend<Operation, Message>(draft?: { operation?: Operation; firstMessage?: Message }) {
    return draft?.operation ?? draft?.firstMessage;
}

let sending = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function isDraftSending(key: string): boolean {
    return sending.has(key);
}

export function setDraftSending(key: string, value: boolean): void {
    if (isDraftSending(key) === value) return;
    sending = new Set(sending);
    if (value) sending.add(key);
    else sending.delete(key);
    for (const listener of listeners) listener();
}

export function useDraftSending(key: string | undefined): boolean {
    return useSyncExternalStore(subscribe, () => key !== undefined && sending.has(key));
}

export function useSendingDrafts(): ReadonlySet<string> {
    return useSyncExternalStore(subscribe, () => sending);
}
