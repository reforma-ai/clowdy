import { Button } from '@clowdy/components/Button';
import { ListBoxItem, Menu, MenuHeader, MenuItem, MenuSection, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { ChevronDown } from '@clowdy/icons/10';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { ComposerPill } from '../chats/ComposerPill';
import { backends } from './backendsStore';
import { isThisComputer } from './backendsView';
import styles from './SharedChat.module.css';
import { chatMachineGroups } from './sharedChatMachines';

import type { BackendChat, BackendChatCommand, BackendChatRoutes, BackendFolder } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

type CreateBody = BackendChatRoutes['POST /v1/spaces/:space/chats']['body'];

/**
 * A new chat of a shared Space, pinned to the machine picked here and made through the backend's own chat route, which checks the
 * member, the machine and its grant for the Space. Nothing falls back to this computer: a refusal stays on the form.
 */
export const SharedChatStart = observer(function SharedChatStart({
    choice,
    initialMachineId,
    task,
    onStarted,
}: {
    choice: SharedSpace;
    /** The machine picked before the form opened (the local composer's menu of a linked project). */
    initialMachineId?: string;
    /** A shared task the chat starts: the backend sends it as the first message when no text is given. */
    task?: { id: string; key: string; title: string };
    onStarted: (chat: BackendChat) => void;
}) {
    const { connection, space } = choice;
    const path = `/v1/spaces/${encodeURIComponent(space.id)}`;
    const [folders, setFolders] = useState<BackendFolder[]>();
    const [folderError, setFolderError] = useState('');
    const [folderId, setFolderId] = useState<string>();
    const [worktree, setWorktree] = useState(Boolean(initialMachineId));
    const [chosenIdentity, setChosenIdentity] = useState<'team' | 'personal'>();
    // A new chat is its creator's alone until they choose the team, here or later with Share.
    const [visibility, setVisibility] = useState<'private' | 'team'>('private');
    const [machineId, setMachineId] = useState<string | undefined>(initialMachineId);
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const [error, setError] = useState('');
    // A retry of the same message to the same place reuses its key, so a lost answer never makes a second chat.
    const attempt = useRef<{ commandId: string; signature: string }>(undefined);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    useEffect(() => {
        let active = true;
        backends
            .request<BackendFolder[]>(connection.id, 'GET', `${path}/folders`)
            .then(list => {
                if (!active) return;
                setFolders(list);
                setFolderId(current => current ?? list[0]?.id);
            })
            .catch(failure => {
                if (active) setFolderError(String(failure instanceof Error ? failure.message : failure));
            });
        return () => {
            active = false;
        };
    }, [connection.id, path]);

    const directory = backends.directories.get(connection.id);
    const groups =
        directory && !directory.error ? chatMachineGroups(directory.machines, directory.teams, space.id) : [];
    const choices = groups.flatMap(group => group.choices);
    const current = choices.find(item => item.machine.id === machineId);
    const fallback = choices.find(
        item =>
            !item.block &&
            connection.backendId &&
            isThisComputer(item.machine, connection.backendId, backends.worker.memberships)
    );
    // This computer is only a default before any choice: a chosen machine that leaves the directory is never replaced.
    const selected = machineId === undefined ? fallback : current;
    const folder = folders?.find(item => item.id === folderId);
    const ownsMachine = Boolean(selected && connection.user && selected.machine.ownerUserId === connection.user.id);
    const gitIdentity = ownsMachine
        ? (chosenIdentity ??
          (initialMachineId && selected?.machine.teamId === null && visibility === 'private' ? 'personal' : 'team'))
        : 'team';

    const unavailable = !directory
        ? 'Loading machines…'
        : directory.error
          ? "Couldn't refresh machines"
          : choices.length === 0
            ? 'No machines on this backend'
            : !selected
              ? machineId === undefined
                  ? choices.every(item => item.block)
                      ? 'No machine can run this chat now. Bring one online, or add one to this Space in Settings > Machines.'
                      : 'Choose a machine'
                  : 'The chosen machine is no longer available, choose another'
              : selected.block
                ? `${selected.machine.name}: ${selected.block}`
                : folderError
                  ? "Couldn't read the Space's folders"
                  : !folders
                    ? 'Loading folders…'
                    : folders.length === 0
                      ? 'The Space has no folders yet'
                      : undefined;
    const canSend = !unavailable && !sending && (Boolean(task) || text.trim().length > 0) && Boolean(folder);

    const send = async () => {
        if (!canSend || !selected || !folder) return;
        // Pin an implicit default, so a later directory change cannot move this message or its retry elsewhere.
        setMachineId(selected.machine.id);
        const body: Omit<CreateBody, 'commandId'> = {
            machineId: selected.machine.id,
            folderId: folder.id,
            workspace: worktree && folder.git ? { mode: 'worktree' } : { mode: 'root' },
            visibility,
            ...(task && { taskId: task.id }),
            ...(text.trim() && { text: text.trim() }),
        };
        const gitFolders = (folders ?? []).filter(item => item.git);
        if (gitFolders.length > 0)
            body.gitIdentities = Object.fromEntries(gitFolders.map(item => [item.id, gitIdentity]));
        const signature = JSON.stringify(body);
        if (attempt.current?.signature !== signature) attempt.current = { commandId: crypto.randomUUID(), signature };
        setSending(true);
        setError('');
        try {
            const result = await backends.request<{ chat: BackendChat; command: BackendChatCommand }>(
                connection.id,
                'POST',
                `${path}/chats`,
                { ...body, commandId: attempt.current.commandId }
            );
            if (!mounted.current) return;
            attempt.current = undefined;
            setText('');
            onStarted(result.chat);
        } catch (failure) {
            if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            if (mounted.current) setSending(false);
        }
    };

    return (
        <div className={styles.start}>
            <Text variant="heading-4">New chat</Text>
            {task && (
                <Text color="secondary" variant="sm">
                    {`Task ${task.key}: ${task.title}`}
                </Text>
            )}
            <Textarea
                aria-label="Message"
                placeholder={task ? 'Add instructions, or start with the task' : 'What should the agent do?'}
                value={text}
                onChange={setText}
                autoResize
                rows={3}
                onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void send();
                    }
                }}
            />
            <div className={styles.controls}>
                <MenuTrigger>
                    <ComposerPill aria-label={`Machine: ${selected?.machine.name ?? 'none'}`}>
                        {selected?.machine.name ?? 'Choose a machine'} <ChevronDown aria-hidden />
                    </ComposerPill>
                    <Popover placement="top start" spacing="xs" width={300}>
                        <PopoverScroll maxHeight={360}>
                            <Menu
                                aria-label="Chat machine"
                                selectionMode="single"
                                selectedKeys={selected ? [selected.machine.id] : []}
                                onSelectionChange={keys => {
                                    if (keys === 'all') return;
                                    const key = [...keys][0];
                                    if (typeof key === 'string') {
                                        setMachineId(key);
                                        setChosenIdentity(undefined);
                                    }
                                    setError('');
                                }}
                            >
                                {groups.map(group => (
                                    <MenuSection key={group.teamId ?? 'personal'} aria-label={group.title}>
                                        <MenuHeader>{group.title}</MenuHeader>
                                        {group.choices.map(({ machine, block }) => (
                                            <MenuItem
                                                key={machine.id}
                                                id={machine.id}
                                                text={machine.name}
                                                description={block}
                                                isDisabled={Boolean(block)}
                                            />
                                        ))}
                                    </MenuSection>
                                ))}
                            </Menu>
                        </PopoverScroll>
                    </Popover>
                </MenuTrigger>
                {folders && folders.length > 1 && (
                    <Select
                        aria-label="Folder"
                        size="sm"
                        items={folders.map(item => ({ id: item.id, label: item.name }))}
                        selectedKey={folderId}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string') setFolderId(key);
                        }}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} />}
                    </Select>
                )}
                {folder?.git && (
                    <Select
                        aria-label="Workspace"
                        size="sm"
                        items={[
                            { id: 'root', label: 'Folder' },
                            { id: 'worktree', label: 'New worktree' },
                        ]}
                        selectedKey={worktree ? 'worktree' : 'root'}
                        onSelectionChange={(key: unknown) => setWorktree(key === 'worktree')}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} />}
                    </Select>
                )}
                {ownsMachine && folders?.some(item => item.git) && (
                    <Select
                        aria-label="Git identity"
                        size="sm"
                        items={[
                            { id: 'team', label: 'Team GitHub', description: 'Use the backend team repository access' },
                            {
                                id: 'personal',
                                label: 'Machine account',
                                description: 'Use Git credentials configured on this machine',
                            },
                        ]}
                        selectedKey={gitIdentity}
                        onSelectionChange={(key: unknown) => {
                            if (key === 'team' || key === 'personal') setChosenIdentity(key);
                        }}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} description={item.description} />}
                    </Select>
                )}
                <Select
                    aria-label="Who can read the chat"
                    size="sm"
                    items={[
                        { id: 'private', label: 'Private' },
                        { id: 'team', label: 'Team' },
                    ]}
                    selectedKey={visibility}
                    onSelectionChange={(key: unknown) => {
                        if (key === 'private' || key === 'team') {
                            setVisibility(key);
                            setChosenIdentity(undefined);
                        }
                    }}
                >
                    {item => (
                        <ListBoxItem
                            id={item.id}
                            text={item.label}
                            description={item.id === 'private' ? 'Only you' : 'Everyone in the team'}
                        />
                    )}
                </Select>
                <Button size="sm" variant="filled" color="primary" isDisabled={!canSend} onPress={() => void send()}>
                    {sending ? 'Starting…' : 'Start chat'}
                </Button>
            </div>
            {(error || unavailable) && (
                <Text color={error ? 'danger' : 'secondary'} variant="sm" role={error ? 'alert' : undefined}>
                    {error || unavailable}
                </Text>
            )}
        </div>
    );
});
