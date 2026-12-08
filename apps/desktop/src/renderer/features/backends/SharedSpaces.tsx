import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../stores';
import { ProjectState } from '../../stores/ProjectState';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionName } from './backendsView';
import { SharedHistory } from './SharedHistory';
import { BackendTaskSource } from './taskSource';

import type { BackendSettingsDocument, BackendSpace } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Transport } from '../../daemon/transport';

export interface SharedSpace {
    connection: BackendConnection;
    space: BackendSpace;
}

export async function readSharedSpaces(store = backends): Promise<{ spaces: SharedSpace[]; warning: string }> {
    const results = await Promise.allSettled(
        store.connected
            .filter(connection => store.connectionOfBackend(connection.backendId!)?.id === connection.id)
            .map(async connection => {
                const spaces = await store.request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces');
                const current = store.connectionOf(connection.id);
                if (
                    current?.backendId !== connection.backendId ||
                    current?.user?.id !== connection.user?.id ||
                    !store.connected.includes(current)
                )
                    return [];
                return spaces
                    .filter(
                        space =>
                            !store.worker.links.some(
                                link => link.backendId === connection.backendId && link.spaceId === space.id
                            )
                    )
                    .map(space => ({ connection, space }));
            })
    );
    return {
        spaces: results.flatMap(result => (result.status === 'fulfilled' ? result.value : [])),
        warning: results.some(result => result.status === 'rejected') ? "Couldn't read spaces from every backend" : '',
    };
}

export const keyOf = ({ connection, space }: SharedSpace) =>
    JSON.stringify([connection.id, connection.backendId, connection.user?.id, space.id]);

/** Collaboration-only entry: never selects or creates a daemon project. */
export function openSharedSpace(transport: Transport, selected?: SharedSpace) {
    openFormDialog({
        width: 680,
        ariaLabel: 'Shared spaces',
        component: <SharedSpaces transport={transport} initial={selected ? keyOf(selected) : undefined} />,
    });
}

export function SharedSpacesButton() {
    const root = useRootStore();
    if (!backends.available) return null;
    return (
        <Button size="sm" variant="filling" onPress={() => openSharedSpace(root.transport)}>
            Shared spaces
        </Button>
    );
}

export function SharedSpaces({ transport, initial }: { transport: Transport; initial?: string }) {
    const [choices, setChoices] = useState<SharedSpace[]>([]);
    const [selected, setSelected] = useState<string | undefined>(initial);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const connectionKey = JSON.stringify(backends.connected.map(c => [c.id, c.backendId, c.user?.id]));
    const linkKey = JSON.stringify(backends.worker.links);

    useEffect(() => {
        let active = true;
        setChoices([]);
        setLoading(true);
        setError('');
        readSharedSpaces().then(
            ({ spaces, warning }) => {
                if (active) {
                    setChoices(spaces);
                    setError(warning);
                    setLoading(false);
                }
            },
            failure => {
                if (active) {
                    setError(String(failure));
                    setLoading(false);
                }
            }
        );
        return () => {
            active = false;
        };
    }, [connectionKey, linkKey]);

    const choice = choices.find(
        item =>
            keyOf(item) === selected &&
            backends.connected.some(
                c =>
                    c.id === item.connection.id &&
                    c.backendId === item.connection.backendId &&
                    c.user?.id === item.connection.user?.id
            ) &&
            backends.connectionOfBackend(item.connection.backendId!)?.id === item.connection.id
    );

    return (
        <DialogLayout
            title="Shared spaces"
            description="Manage tasks and read chat history without a local folder"
            className={styles.form}
        >
            {loading && <Text>Loading…</Text>}
            {error && <Text>{error}</Text>}
            {!loading && !error && choices.length === 0 && <Text>No additional shared spaces</Text>}
            {choices.length > 0 && (
                <ListBox
                    aria-label="Shared spaces"
                    selectionMode="single"
                    selectedKeys={selected ? [selected] : []}
                    onSelectionChange={keys => {
                        if (keys !== 'all') setSelected([...keys][0]?.toString());
                    }}
                >
                    {choices.map(item => (
                        <ListBoxItem
                            key={keyOf(item)}
                            id={keyOf(item)}
                            text={item.space.name}
                            description={connectionName(item.connection)}
                        />
                    ))}
                </ListBox>
            )}
            {choice && <SharedBoard key={keyOf(choice)} choice={choice} transport={transport} />}
        </DialogLayout>
    );
}

export const SharedBoard = observer(function SharedBoard({
    choice,
    transport,
}: {
    choice: SharedSpace;
    transport: Transport;
}) {
    const [state] = useState(
        () =>
            new ProjectState(transport, {
                id: keyOf(choice),
                name: choice.space.name,
                folders: [],
                taskPrefix: '',
                settings: {},
                createdAt: 0,
                position: 0,
            })
    );
    const [source] = useState(
        () =>
            new BackendTaskSource(
                {
                    backendId: choice.connection.backendId!,
                    spaceId: choice.space.id,
                    uiProjectId: state.id,
                },
                backends
            )
    );
    const [taskId, setTaskId] = useState<string>();
    const [title, setTitle] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        source.attach(state);
        const stop = source.watch();
        return () => {
            stop();
            source.dispose();
        };
    }, [source, state]);
    const task = taskId ? state.tasks.get(taskId) : undefined;
    const save = async (input: Parameters<typeof source.command>[0]) => {
        const current = source.connection;
        if (pending || current?.id !== choice.connection.id || current?.user?.id !== choice.connection.user?.id) return;
        setPending(true);
        setError('');
        const result = await source.command(input);
        if (!result.ok) setError(result.error.message);
        else if (input.type !== 'task.update' || input.title !== undefined) setTitle('');
        setPending(false);
    };
    const disabled = pending || !!source.unavailable || !source.loaded || (taskId !== undefined && !task);
    return (
        <div className={styles.stack}>
            {source.unavailable ? (
                <>
                    <Text>{source.unavailable}</Text>
                    <Button onPress={() => void source.refresh()}>Retry tasks</Button>
                </>
            ) : (
                !source.loaded && <Text>Loading tasks…</Text>
            )}
            {source.loaded && !source.unavailable && (
                <>
                    <ListBox
                        aria-label="Tasks"
                        selectionMode="single"
                        selectedKeys={taskId ? [taskId] : []}
                        onSelectionChange={keys => {
                            if (!pending && keys !== 'all') {
                                setTaskId([...keys][0]?.toString());
                                setTitle('');
                            }
                        }}
                    >
                        {state.taskList.map(item => (
                            <ListBoxItem
                                key={item.id}
                                id={item.id}
                                text={`${item.key} — ${item.title}`}
                                description={state.statuses.find(status => status.id === item.statusId)?.name}
                            />
                        ))}
                    </ListBox>
                    {task && (
                        <>
                            <Text>{task.description}</Text>
                            <Select
                                aria-label="Status"
                                items={state.statuses.map(status => ({ id: status.id, label: status.name }))}
                                selectedKey={task.statusId}
                                isDisabled={disabled}
                                onSelectionChange={(key: unknown) =>
                                    key != null &&
                                    void save({ type: 'task.update', taskId: task.id, statusId: String(key) })
                                }
                            >
                                {item => <ListBoxItem id={item.id} text={item.label} />}
                            </Select>
                        </>
                    )}
                    <Input
                        type="text"
                        aria-label="Task title"
                        isDisabled={pending}
                        value={title}
                        onChange={setTitle}
                        placeholder={task ? 'New title' : 'Task title'}
                    />
                    <Button
                        isDisabled={disabled || !title.trim()}
                        onPress={() =>
                            void save(
                                task
                                    ? { type: 'task.update', taskId: task.id, title: title.trim() }
                                    : { type: 'task.create', projectId: state.id, title: title.trim() }
                            )
                        }
                    >
                        {task ? 'Rename task' : 'Create task'}
                    </Button>
                    {taskId && (
                        <Button
                            isDisabled={pending}
                            onPress={() => {
                                setTaskId(undefined);
                                setTitle('');
                            }}
                        >
                            New task
                        </Button>
                    )}
                </>
            )}
            {error && <Text>{error}</Text>}
            <SharedHistory choice={choice} />
            <Preferences choice={choice} />
        </div>
    );
});

function Preferences({ choice }: { choice: SharedSpace }) {
    const [doc, setDoc] = useState<BackendSettingsDocument>();
    const [team, setTeam] = useState<BackendSettingsDocument>();
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const path = '/v1/settings/user';
    const id = choice.connection.id;
    useEffect(() => {
        let active = true;
        backends.request<BackendSettingsDocument>(id, 'GET', path).then(
            value => {
                if (active) setDoc(value);
            },
            failure => {
                if (active) setError(String(failure));
            }
        );
        backends
            .request<BackendSettingsDocument>(
                id,
                'GET',
                `/v1/teams/${encodeURIComponent(choice.space.teamId)}/settings`
            )
            .then(
                value => {
                    if (active) setTeam(value);
                },
                () => undefined
            );
        return () => {
            active = false;
        };
    }, [id, choice.space.teamId]);
    return (
        <div className={styles.stack}>
            <Text>Member preferences</Text>
            {team && (
                <Text>
                    Team PR attribution policy:{' '}
                    {team.values.pullRequestAttribution === undefined
                        ? 'Default'
                        : team.values.pullRequestAttribution
                          ? 'On'
                          : 'Off'}
                </Text>
            )}
            {doc && (
                <Select
                    aria-label="Member PR attribution"
                    isDisabled={pending}
                    selectedKey={
                        doc.values.pullRequestAttribution === undefined
                            ? 'default'
                            : doc.values.pullRequestAttribution
                              ? 'on'
                              : 'off'
                    }
                    items={[
                        { id: 'default', label: 'Use default' },
                        { id: 'on', label: 'On' },
                        { id: 'off', label: 'Off' },
                    ]}
                    onSelectionChange={async (key: unknown) => {
                        const current = backends.connectionOf(id);
                        if (
                            pending ||
                            current?.backendId !== choice.connection.backendId ||
                            current?.user?.id !== choice.connection.user?.id
                        )
                            return;
                        if (key !== 'default' && key !== 'on' && key !== 'off') return;
                        setPending(true);
                        setError('');
                        const values = { ...doc.values };
                        if (key === 'default') delete values.pullRequestAttribution;
                        else values.pullRequestAttribution = key === 'on';
                        try {
                            setDoc(
                                await backends.request<BackendSettingsDocument>(id, 'PUT', path, {
                                    values,
                                    revision: doc.revision,
                                })
                            );
                        } catch (failure) {
                            setError(String(failure));
                            setDoc(undefined);
                        } finally {
                            setPending(false);
                        }
                    }}
                >
                    {item => <ListBoxItem id={item.id} text={item.label} />}
                </Select>
            )}
            {error && <Text>{error}</Text>}
        </div>
    );
}
