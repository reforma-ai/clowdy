import { useEffect, useState } from 'react';

import { backends } from './backendsStore';
import { keyOf } from './sharedSpaceDirectory';

import type { BackendChat } from '@clowdy/protocol';
import type { RoutedChatIdentity } from '../../stores/UiStore';
import type { SharedSpace } from './sharedSpaceDirectory';

export const routedChatKey = (chat: RoutedChatIdentity) => `@routed:${JSON.stringify(chat)}`;

export function routedIdentity(choice: SharedSpace, chat: BackendChat): RoutedChatIdentity {
    return {
        connectionId: choice.connection.id,
        backendId: choice.connection.backendId!,
        accountId: choice.connection.user!.id,
        spaceId: choice.space.id,
        chatId: chat.id,
        machineId: chat.machineId,
    };
}

export function matchesRoutedChoice(identity: RoutedChatIdentity, choice: SharedSpace | undefined): boolean {
    return (
        !!choice &&
        identity.connectionId === choice.connection.id &&
        identity.backendId === choice.connection.backendId &&
        identity.accountId === choice.connection.user?.id &&
        identity.spaceId === choice.space.id
    );
}

export function useRoutedChats(choice: SharedSpace | undefined): BackendChat[] {
    const key = choice ? keyOf(choice) : '';
    const [result, setResult] = useState<{ key: string; chats: BackendChat[] }>();
    useEffect(() => {
        if (!choice) return;
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        const read = async () => {
            try {
                const chats = await backends.request<BackendChat[]>(
                    choice.connection.id,
                    'GET',
                    `/v1/spaces/${encodeURIComponent(choice.space.id)}/chats`
                );
                if (active) setResult({ key, chats });
            } catch {
                if (active) setResult({ key, chats: [] });
            } finally {
                if (active) timer = setTimeout(read, 3000);
            }
        };
        void read();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [key]);
    return result?.key === key ? result.chats : [];
}
