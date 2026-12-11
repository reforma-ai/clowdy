import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { PanelContent, PanelLoadingState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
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
import { sharedChatRequests, sharedStartRequests } from './linkedSharedChats';
import { useMachinesPolling } from './MachinesPage';
import { SharedChatReply } from './SharedChatReply';
import { SharedChatStart } from './SharedChatStart';
import { chatPath, failureText, useSharedResponses } from './sharedChatActions';
import { keyOf } from './sharedSpaceDirectory';

import type { BackendChat, BackendChatCommand, BackendChatItem } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { SharedStartTask } from './linkedSharedChats';
import type { SharedSpace } from './sharedSpaceDirectory';

function isCurrent(choice: SharedSpace) {
    const { id, backendId, user } = choice.connection;
    return backends.connected.some(
        connection => connection.id === id && connection.backendId === backendId && connection.user?.id === user?.id
    );
}

// Leaving the identity, even temporarily, unmounts the transcript rather than retaining private rows for a reconnect.
interface HistoryProps {
    choice: SharedSpace;
    selectedChatId?: string;
    embedded?: boolean;
    /** A linked local project: opens on the new-chat form on this machine (`at` reopens it for a repeated pick). */
    start?: { machineId?: string; at: number };
    /** A linked local project: goes back to its local chats. */
    onLocalChats?: () => void;
    onCreated?: (chat: BackendChat) => void;
}

export const SharedHistory = observer(function SharedHistory(props: HistoryProps) {
    return isCurrent(props.choice) ? (
        <History
            key={`${backends.chatListRevision}:${keyOf(props.choice)}:${props.start?.at ?? ''}:${props.selectedChatId ?? ''}`}
            {...props}
        />
    ) : null;
});

const History = observer(function History({
    choice,
    start,
    onLocalChats,
    onCreated,
    selectedChatId,
    embedded,
}: HistoryProps) {
    const project = useProjectState();
    const ui = useProjectUi();
    const [chats, setChats] = useState<BackendChat[]>([]);
    const [chatId, setChatId] = useState<string | undefined>(selectedChatId);
    const [transcript, setTranscript] = useState<{ chatId: string; rows: BackendChatItem[] }>();
    const [error, setError] = useState('');
    const [loaded, setLoaded] = useState(false);
    const [tasks, setTasks] = useState(false);
    const [starting, setStarting] = useState(Boolean(start?.machineId));
    const [commands, setCommands] = useState<{ chatId: string; list: BackendChatCommand[] }>();
    const path = `/v1/spaces/${encodeURIComponent(choice.space.id)}/chats`;
    const { id, backendId, user } = choice.connection;
    // A chat another screen asked for (a task's Chats section) is selected once, then the request is spent.
    const requested = sharedChatRequests.of(project.id);
    useEffect(() => {
        if (!requested) return;
        setChatId(requested);
        setTasks(false);
        setStarting(false);
        setStartFor(undefined);
        sharedChatRequests.clear(project.id, requested);
    }, [requested, project.id]);

    // A new chat for a task (Start on a shared task) opens the form with that task.
    const startRequest = sharedStartRequests.of(project.id);
    const [startFor, setStartFor] = useState<SharedStartTask>();
    useEffect(() => {
        if (!startRequest) return;
        setStartFor(startRequest);
        setTasks(false);
        setStarting(true);
        sharedStartRequests.clear(project.id, startRequest.id);
    }, [startRequest, project.id]);

    useMachinesPolling(backends);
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
                    if (!embedded) setChatId(list[0]?.id);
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
                // Command states only explain sends; the transcript stays readable when they cannot be read.
                const detail = await backends
                    .request<{ chat: BackendChat; commands: BackendChatCommand[] }>(
                        id,
                        'GET',
                        `${path}/${encodeURIComponent(selected.id)}`
                    )
                    .catch(() => undefined);
                if (current() && detail) setCommands({ chatId: selected.id, list: detail.commands });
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
    const machine = chat
        ? backends.directories.get(id)?.machines.find(machine => machine.id === chat.machineId)
        : undefined;
    const responses = useSharedResponses({ connectionId: id, userId: user?.id, chat, machine, items });
    const userName = (userId: string) =>
        userId === user?.id
            ? user.name
            : (project.source?.assignees.find(member => member.id === userId)?.name ?? 'Member');
    const machineName = chat
        ? (project.source?.machineNames.get(chat.machineId) ?? machine?.name ?? 'Machine')
        : undefined;
    const started = (created: BackendChat) => {
        if (onCreated) {
            onCreated(created);
            return;
        }
        setChats(list => (list.some(item => item.id === created.id) ? list : [created, ...list]));
        setChatId(created.id);
        setStarting(false);
        setStartFor(undefined);
        setTasks(false);
    };
    const openTask = (taskId: string) => {
        ui.openTask(taskId);
        setTasks(true);
    };
    // Its creator makes a private chat the team's, after saying plainly that the earlier messages become readable too.
    const share = (target: BackendChat) =>
        openConfirmModal({
            title: 'Share chat with the team',
            message:
                'Everyone in the team of this Space will be able to read this chat, including all its earlier messages. Members allowed on its machine can also continue it. This cannot be undone.',
            confirmLabel: 'Share with team',
            onConfirm: async () => {
                try {
                    const shared = await backends.request<BackendChat>(id, 'POST', `${chatPath(target)}/share`);
                    setChats(list => list.map(item => (item.id === shared.id ? shared : item)));
                    toast.success({ message: 'The chat is shared with the team' });
                } catch (failure) {
                    toast.error({ message: failureText(failure) });
                }
            },
        });

    const Container = embedded ? EmbeddedHistory : SidebarLayout;
    return (
        <Container
            screen="agents"
            defaultWidth={270}
            maxWidth={320}
            sidebar={
                <div className={rail.list}>
                    <SidebarHeading
                        className={rail.heading}
                        title={spaceSwitcher.mode === 'rail' ? choice.space.name : <ProjectSelect />}
                    >
                        <Button
                            size="sm"
                            variant="bordered"
                            onPress={() => {
                                setStarting(true);
                                setStartFor(undefined);
                                setTasks(false);
                            }}
                        >
                            New chat
                        </Button>
                        {onLocalChats && (
                            <Button size="sm" variant="bordered" onPress={onLocalChats}>
                                Local chats
                            </Button>
                        )}
                        <Button size="sm" variant="bordered" onPress={() => setTasks(value => !value)}>
                            {tasks ? 'Chats' : 'Tasks'}
                        </Button>
                    </SidebarHeading>
                    <PanelContent contentClass={rail.content}>
                        <ListBox
                            aria-label="Shared chats"
                            selectionMode="single"
                            disallowEmptySelection
                            selectedKeys={!tasks && !starting && chatId ? [chatId] : []}
                            onSelectionChange={keys => {
                                if (keys === 'all') return;
                                setChatId([...keys][0]?.toString());
                                setTasks(false);
                                setStarting(false);
                                setStartFor(undefined);
                            }}
                        >
                            {chats.map(chat => (
                                <ListBoxItem
                                    key={chat.id}
                                    id={chat.id}
                                    text={chat.title}
                                    description={chat.visibility === 'private' ? 'Private' : undefined}
                                />
                            ))}
                        </ListBox>
                    </PanelContent>
                </div>
            }
        >
            {tasks ? (
                <TasksScreen />
            ) : starting || (!embedded && loaded && !error && chats.length === 0) ? (
                <section className={layout.main} aria-label="New chat">
                    <SharedChatStart
                        key={startFor?.id}
                        choice={choice}
                        initialMachineId={start?.machineId}
                        task={startFor}
                        onStarted={started}
                    />
                </section>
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
                                <div className={header.line}>
                                    <Text variant="heading-4" truncate>
                                        {chat.title}
                                    </Text>
                                </div>
                                <div className={styles.title}>
                                    <Chip tooltip="Machine">{machineName}</Chip>
                                    <Chip tooltip="Created by">{userName(chat.creatorUserId)}</Chip>
                                    <Chip
                                        tooltip={
                                            chat.visibility === 'private'
                                                ? 'Only you can read this chat'
                                                : 'Everyone in the team can read this chat'
                                        }
                                    >
                                        {chat.visibility === 'private' ? 'Private' : 'Team'}
                                    </Chip>
                                    {chat.taskIds?.map(id => {
                                        const task = project.taskById(id);
                                        return task && <TaskChip key={id} task={task} onPress={() => openTask(id)} />;
                                    })}
                                    {chat.visibility === 'private' && chat.creatorUserId === user?.id && (
                                        <Button size="xs" variant="bordered" onPress={() => share(chat)}>
                                            Share with team
                                        </Button>
                                    )}
                                </div>
                            </div>
                            {rows ? (
                                <StreamView
                                    key={`stream-${chat.id}`}
                                    items={responses.items}
                                    onAnswer={responses.onAnswer}
                                    onDecide={responses.onDecide}
                                    links={{
                                        machineContentUnavailable: true,
                                        taskOfKey: key => project.taskList.find(task => task.key === key),
                                        onOpenTask: openTask,
                                        authorOfMessage: itemId => {
                                            const actor = actors.get(itemId);
                                            return actor ? userName(actor) : undefined;
                                        },
                                    }}
                                />
                            ) : (
                                <PanelLoadingState label="Loading messages…" />
                            )}
                            <SharedChatReply
                                key={JSON.stringify([
                                    choice.connection.id,
                                    choice.connection.user?.id,
                                    chat.spaceId,
                                    chat.id,
                                ])}
                                choice={choice}
                                chat={chat}
                                commands={commands?.chatId === chat.id ? commands.list : []}
                                machineName={machineName ?? 'Machine'}
                            />
                        </>
                    ) : (
                        <div className={layout.empty}>
                            <Text color="secondary">{embedded ? 'Chat unavailable in this Space' : 'No chats'}</Text>
                        </div>
                    )}
                </section>
            )}
        </Container>
    );
});

function EmbeddedHistory({
    children,
}: {
    children: ReactNode;
    sidebar?: ReactNode;
    screen?: string;
    defaultWidth?: number;
    maxWidth?: number;
}) {
    return <>{children}</>;
}
