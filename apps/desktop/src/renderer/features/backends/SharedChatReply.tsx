import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { backends } from './backendsStore';
import styles from './SharedChat.module.css';
import { chatActionAllowed, chatPath, chatRunActive, failureText, useCommandIds } from './sharedChatActions';
import { chatMachineBlock } from './sharedChatMachines';

import type { BackendChat, BackendChatCommand } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

/** Why the member cannot send to the chat now, or nothing. Reading never depends on the machine. */
export function replyBlock(
    chat: BackendChat,
    machine: Parameters<typeof chatMachineBlock>[0] | undefined,
    machineName: string
): string | undefined {
    if (chat.state === 'pending') return `Starting on ${machineName}`;
    if (chat.state === 'failed') return chat.error ? `Couldn't start: ${chat.error}` : "Couldn't start the chat";
    // A machine the member may not use is not in their directory at all.
    if (!machine) return 'Read-only';
    const block = chatMachineBlock(machine, chat.spaceId, 'chat.send');
    if (!block) return undefined;
    const reason = block === 'Offline' ? 'is offline' : `(${block.charAt(0).toLowerCase()}${block.slice(1)})`;
    return `Read-only: ${machineName} ${reason}`;
}

/** The newest command of the member that did not reach the machine, or that still waits for it. */
export function commandNotice(commands: readonly BackendChatCommand[], userId: string | undefined): string | undefined {
    const mine = commands.filter(command => command.actorUserId === userId && command.kind !== 'create');
    const last = mine[mine.length - 1];
    if (!last) return undefined;
    if (last.state === 'failed' || last.state === 'expired')
        return last.error ? `Not delivered: ${last.error}` : 'Not delivered';
    if (last.state === 'pending') return 'Waiting for the machine';
    return undefined;
}

/** The member's newest command of the chat that still waits for the machine: its sender may withdraw it. */
export function withdrawableCommand(
    commands: readonly BackendChatCommand[],
    userId: string | undefined
): BackendChatCommand | undefined {
    const mine = commands.filter(command => command.actorUserId === userId && command.kind !== 'create');
    const last = mine[mine.length - 1];
    return last?.state === 'pending' ? last : undefined;
}

/** A follow-up message to a shared chat through the backend's message route, on the chat's own machine only. */
export const SharedChatReply = observer(function SharedChatReply({
    choice,
    chat,
    commands,
    machineName,
}: {
    choice: SharedSpace;
    chat: BackendChat;
    commands: readonly BackendChatCommand[];
    machineName: string;
}) {
    const { connection } = choice;
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const [error, setError] = useState('');
    const attempt = useRef<{ commandId: string; text: string }>(undefined);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const ids = useCommandIds();
    const [stopping, setStopping] = useState(false);
    const [withdrawing, setWithdrawing] = useState(false);
    const directory = backends.directories.get(connection.id);
    const machine = directory?.machines.find(item => item.id === chat.machineId);
    const block = replyBlock(chat, machine, machineName);
    const notice = commandNotice(commands, connection.user?.id);
    const waiting = withdrawableCommand(commands, connection.user?.id);
    const canStop = chatRunActive(chat) && chatActionAllowed(chat, machine, 'chat.cancel');

    // Stop and Withdraw name this chat's route only; the backend checks the member's machine use and the sender again.
    const stop = async () => {
        if (stopping) return;
        setStopping(true);
        setError('');
        // A retry of the same Stop at the same point of the chat reuses its ID; a later Stop is a new command.
        const content = `cancel:${chat.runStatus}:${chat.seq}`;
        try {
            await backends.request<BackendChatCommand>(connection.id, 'POST', `${chatPath(chat)}/cancel`, {
                commandId: ids.of(content),
            });
            ids.done(content);
        } catch (failure) {
            if (mounted.current) setError(failureText(failure));
        } finally {
            if (mounted.current) setStopping(false);
        }
    };

    const withdraw = async (command: BackendChatCommand) => {
        if (withdrawing) return;
        setWithdrawing(true);
        setError('');
        try {
            await backends.request<BackendChatCommand>(
                connection.id,
                'POST',
                `${chatPath(chat)}/commands/${encodeURIComponent(command.id)}/withdraw`
            );
        } catch (failure) {
            if (mounted.current) setError(failureText(failure));
        } finally {
            if (mounted.current) setWithdrawing(false);
        }
    };

    const status = (error || notice) && (
        <div className={styles.controls}>
            <Text color={error ? 'danger' : 'secondary'} variant="sm" role={error ? 'alert' : undefined}>
                {error || notice}
            </Text>
            {waiting && (
                <Button size="sm" variant="ghost" isPending={withdrawing} onPress={() => void withdraw(waiting)}>
                    Withdraw
                </Button>
            )}
        </div>
    );

    if (block) {
        return (
            <div className={styles.reply}>
                <Text color="secondary" variant="sm">
                    {block}
                </Text>
                {status}
            </div>
        );
    }

    const send = async () => {
        const words = text.trim();
        if (!words || sending) return;
        if (attempt.current?.text !== words) attempt.current = { commandId: crypto.randomUUID(), text: words };
        setSending(true);
        setError('');
        try {
            await backends.request<BackendChatCommand>(connection.id, 'POST', `${chatPath(chat)}/messages`, {
                commandId: attempt.current.commandId,
                text: words,
            });
            if (!mounted.current) return;
            attempt.current = undefined;
            setText('');
        } catch (failure) {
            if (mounted.current) setError(failureText(failure));
        } finally {
            if (mounted.current) setSending(false);
        }
    };

    return (
        <div className={styles.reply}>
            <div className={styles.controls}>
                <Textarea
                    aria-label="Message"
                    placeholder={`Message on ${machineName}`}
                    className={styles.field}
                    value={text}
                    onChange={setText}
                    autoResize
                    rows={1}
                    onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            void send();
                        }
                    }}
                />
                <Button
                    size="sm"
                    variant="filled"
                    color="primary"
                    isDisabled={sending || !text.trim()}
                    onPress={() => void send()}
                >
                    Send
                </Button>
                {canStop && (
                    <Button size="sm" variant="bordered" isPending={stopping} onPress={() => void stop()}>
                        Stop
                    </Button>
                )}
            </div>
            {status}
        </div>
    );
});
