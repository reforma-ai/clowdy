import { useSyncExternalStore } from 'react';

import { openChat } from './archiveChat';

import type { ProjectState, RootStore } from '../../stores';

interface MessageTarget {
    chatId: string;
    itemId: string;
}

let target: MessageTarget | undefined;
const listeners = new Set<() => void>();

function notify() {
    for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export async function openMessage(
    root: RootStore,
    project: ProjectState,
    chatId: string,
    itemId: string
): Promise<void> {
    if (!project.chats.has(chatId)) return;
    const ui = root.ui.forProject(project.id);
    await openChat(root, project, ui, chatId);
    if (ui.chatId !== chatId || ui.draft || ui.runId) return;
    target = { chatId, itemId };
    notify();
}

export function clearMessageTarget(current: MessageTarget): void {
    if (target !== current) return;
    target = undefined;
    notify();
}

export function useMessageTarget(): MessageTarget | undefined {
    return useSyncExternalStore(subscribe, () => target);
}
