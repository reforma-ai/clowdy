import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { PanelContent, PanelLoadingState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { SidebarHeading, SidebarLayout } from '../../shared';
import { TaskChip } from '../../shared/TaskChip';
import { ProjectSelect } from '../../shell/ProjectSelect';
import { useProjectState, useProjectUi } from '../../stores';
import { StreamView } from '../../stream';
import rail from '../agents/AgentList.module.css';
import layout from '../agents/Screen.module.css';
import { spaceSwitcher } from '../agents/spaceSwitcherPreference';
import header from '../chats/ConversationHeader.module.css';
import { Screen as TasksScreen } from '../tasks/Screen';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { keyOf } from './sharedSpaceDirectory';

import type { BackendChat, BackendChatItem } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

function isCurrent(choice: SharedSpace) {
    const { id, backendId, user } = choice.connection;
    return backends.connected.some(
        connection => connection.id === id && connection.backendId === backendId && connection.user?.id === user?.id
    );
}

// Leaving the identity, even temporarily, unmounts the transcript rather than retaining private rows for a reconnect.
export const SharedHistory = observer(function SharedHistory({ choice }: { choice: SharedSpace }) {
    return isCurrent(choice) ? <History key={keyOf(choice)} choice={choice} /> : null;
});

const History = observer(function History({ choice }: { choice: SharedSpace }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const [chats, setChats] = useState<BackendChat[]>([]);
    const [chatId, setChatId] = useState<string>();
    const [transcript, setTranscript] = useState<{ chatId: string; rows: BackendChatItem[] }>();
    const [error, setError] = useState('');
    const [loaded, setLoaded] = useState(false);
    const [tasks, setTasks] = useState(false);
    const path = `/v1/spaces/${encodeURIComponent(choice.space.id)}/chats`;
    const { id, backendId, user } = choice.connection;

    useEffect(() => project.source?.watch(), [project.source]);
    useEffect(() => {
        let active = true;
        let after = 0;
        const byId = new Map<string, BackendChatItem>();
        let timer: ReturnType<typeof setTimeout>;
        const current = () =>
            active &&
            backends.connected.some(
                connection =>
                    connection.id === id && connection.backendId === backendId && connection.user?.id === user?.id
            );
        const read = async () => {
            try {
                const list = await backends.request<BackendChat[]>(id, 'GET', path);
                if (!current()) return;
                setChats(list);
                setLoaded(true);
                const selected = list.find(chat => chat.id === chatId);
                if (!selected) {
                    setTranscript(undefined);
                    byId.clear();
                    after = 0;
                    setChatId(list[0]?.id);
                    setError('');
                    return;
                }
                if (selected.seq < after) {
                    // A restored snapshot can move the cursor backward: do not keep rows from the newer transcript.
                    byId.clear();
                    after = 0;
                    setTranscript(undefined);
                }
                const result = await backends.request<{ seq: number; items: BackendChatItem[] }>(
                    id,
                    'GET',
                    `${path}/${encodeURIComponent(selected.id)}/items?after=${after}`
                );
                if (!current()) return;
                for (const row of result.items) {
                    if (row.item) byId.set(row.itemId, row);
                    else byId.delete(row.itemId);
                }
                if (after === 0 || result.items.length > 0) {
                    setTranscript({ chatId: selected.id, rows: [...byId.values()] });
                }
                after = result.seq;
                setError('');
            } catch (failure) {
                if (!current()) return;
                byId.clear();
                after = 0;
                setChats([]);
                setTranscript(undefined);
                setLoaded(true);
                setError(String(failure));
            } finally {
                if (current()) timer = setTimeout(() => void read(), 3000);
            }
        };
        void read();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [id, backendId, user?.id, path, chatId]);

    const chat = chats.find(chat => chat.id === chatId);
    const rows = transcript?.chatId === chatId ? transcript?.rows : undefined;
    const items = useMemo(
        () => (rows ?? []).flatMap(row => (row.item ? [row.item] : [])).sort((a, b) => a.seq - b.seq),
        [rows]
    );
    const actors = useMemo(() => new Map(rows?.map(row => [row.itemId, row.actorUserId])), [rows]);
    const openTask = (taskId: string) => {
        ui.openTask(taskId);
        setTasks(true);
    };

    return (
        <SidebarLayout
            screen="agents"
            defaultWidth={270}
            maxWidth={320}
            sidebar={
                <div className={rail.list}>
                    <SidebarHeading
                        className={rail.heading}
                        title={spaceSwitcher.mode === 'rail' ? choice.space.name : <ProjectSelect />}
                    >
                        <Button size="sm" variant="bordered" onPress={() => setTasks(value => !value)}>
                            {tasks ? 'Chats' : 'Tasks'}
                        </Button>
                    </SidebarHeading>
                    <PanelContent contentClass={rail.content}>
                        <ListBox
                            aria-label="Shared chats"
                            selectionMode="single"
                            disallowEmptySelection
                            selectedKeys={!tasks && chatId ? [chatId] : []}
                            onSelectionChange={keys => {
                                if (keys === 'all') return;
                                setChatId([...keys][0]?.toString());
                                setTasks(false);
                            }}
                        >
                            {chats.map(chat => (
                                <ListBoxItem key={chat.id} id={chat.id} text={chat.title} />
                            ))}
                        </ListBox>
                    </PanelContent>
                </div>
            }
        >
            {tasks ? (
                <TasksScreen />
            ) : (
                <section className={layout.main} aria-label="Chat">
                    {error ? (
                        <div className={layout.empty}>
                            <Text>{error}</Text>
                        </div>
                    ) : !loaded ? (
                        <PanelLoadingState label="Loading chats…" />
                    ) : chat ? (
                        <>
                            <div className={header.header}>
                                <Text variant="heading-4">{chat.title}</Text>
                                <div className={styles.title}>
                                    <Chip tooltip="Machine">{chat.machineId}</Chip>
                                    <Chip tooltip="Created by">
                                        {chat.creatorUserId === user?.id ? user?.name : chat.creatorUserId}
                                    </Chip>
                                    {chat.taskIds?.map(id => {
                                        const task = project.taskById(id);
                                        return task && <TaskChip key={id} task={task} onPress={() => openTask(id)} />;
                                    })}
                                </div>
                            </div>
                            {rows ? (
                                <StreamView
                                    key={chat.id}
                                    items={items}
                                    links={{
                                        machineContentUnavailable: true,
                                        taskOfKey: key => project.taskList.find(task => task.key === key),
                                        onOpenTask: openTask,
                                    }}
                                    decorate={item => {
                                        const actor = actors.get(item.id);
                                        return (
                                            actor && (
                                                <div
                                                    style={{ textAlign: item.body.kind === 'user' ? 'right' : 'left' }}
                                                >
                                                    <Chip>{actor === user?.id ? user?.name : actor}</Chip>
                                                </div>
                                            )
                                        );
                                    }}
                                />
                            ) : (
                                <PanelLoadingState label="Loading messages…" />
                            )}
                            <div className={header.header}>
                                <Text color="secondary" variant="sm">
                                    Read-only chat history
                                </Text>
                            </div>
                        </>
                    ) : (
                        <div className={layout.empty}>
                            <Text color="secondary">No chats</Text>
                        </div>
                    )}
                </section>
            )}
        </SidebarLayout>
    );
});
