import { Button } from '@clowdy/components/Button';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { useEffect, useState } from 'react';

import styles from './Backends.module.css';
import { backends } from './backendsStore';

import type { BackendChat, BackendChatItem } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

export function SharedHistory({ choice }: { choice: SharedSpace }) {
    const [chats, setChats] = useState<BackendChat[]>([]);
    const [chatId, setChatId] = useState<string>();
    const [items, setItems] = useState<BackendChatItem[]>([]);
    const [error, setError] = useState('');
    const [revision, setRevision] = useState(0);
    const [shown, setShown] = useState(false);
    const path = `/v1/spaces/${encodeURIComponent(choice.space.id)}/chats`;
    const connectionId = choice.connection.id;

    useEffect(() => {
        if (!shown) return;
        let active = true;
        backends.request<BackendChat[]>(connectionId, 'GET', path).then(
            value => {
                if (active) {
                    setChats(value);
                    if (chatId && !value.some(chat => chat.id === chatId)) {
                        setChatId(undefined);
                        setItems([]);
                    }
                    setError('');
                }
            },
            failure => {
                if (active) {
                    setChats([]);
                    setItems([]);
                    setError(String(failure));
                }
            }
        );
        return () => {
            active = false;
        };
    }, [connectionId, path, shown, revision, chatId]);

    useEffect(() => {
        setItems([]);
        if (!shown || !chatId) return;
        let active = true;
        backends
            .request<{ items: BackendChatItem[] }>(
                connectionId,
                'GET',
                `${path}/${encodeURIComponent(chatId)}/items?after=0`
            )
            .then(
                value => {
                    if (active) {
                        setItems(value.items);
                        setError('');
                    }
                },
                failure => {
                    if (active) setError(String(failure));
                }
            );
        return () => {
            active = false;
        };
    }, [connectionId, path, shown, revision, chatId]);

    return (
        <div className={styles.stack}>
            <Button onPress={() => setShown(value => !value)}>
                {shown ? 'Hide chat history' : 'Read chat history'}
            </Button>
            {shown && (
                <>
                    <Text color="secondary">Read-only chat history</Text>
                    <Button onPress={() => setRevision(value => value + 1)}>Refresh history</Button>
                    {error && <Text>{error}</Text>}
                    <ListBox
                        aria-label="Shared chats"
                        selectionMode="single"
                        selectedKeys={chatId ? [chatId] : []}
                        onSelectionChange={keys => {
                            if (keys !== 'all') setChatId([...keys][0]?.toString());
                        }}
                    >
                        {chats.map(chat => (
                            <ListBoxItem id={chat.id} key={chat.id} text={chat.title} description={chat.state} />
                        ))}
                    </ListBox>
                    {items.map(row => {
                        const body = row.item?.body;
                        if (!body || (body.kind !== 'user' && body.kind !== 'assistant')) return null;
                        return (
                            <div key={row.itemId} className={styles.stack}>
                                <Text weight="medium">{body.kind === 'user' ? 'User' : 'Agent'}</Text>
                                <Text>{body.text}</Text>
                            </div>
                        );
                    })}
                </>
            )}
        </div>
    );
}
