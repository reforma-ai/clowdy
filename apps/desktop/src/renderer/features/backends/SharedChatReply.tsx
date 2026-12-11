import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { BACKEND_CHAT_ATTACHMENT_BYTES } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { admitFiles } from '../chats/composerFiles';
import { backends } from './backendsStore';
import styles from './SharedChat.module.css';
import { chatActionAllowed, chatPath, chatRunActive, failureText, useCommandIds } from './sharedChatActions';
import { chatMachineBlock } from './sharedChatMachines';

import type { BackendChat, BackendChatAttachmentUpload, BackendChatCommand, BackendChatUpload } from '@clowdy/protocol';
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

async function encodeAttachment(file: File): Promise<BackendChatAttachmentUpload> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
        name: file.name,
        ...(file.type && { mediaType: file.type }),
        data: btoa(String.fromCharCode(...bytes)),
    };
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
    const [files, setFiles] = useState<File[]>([]);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState('');
    const attempt = useRef<{
        commandId: string;
        text: string;
        files: File[];
        binary: boolean;
        uploads: string[];
    }>(undefined);
    const sendPending = useRef(false);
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
    const binary = machine?.capabilities?.ops.includes('chat.send.uploads') ?? false;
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
        if ((!words && !files.length) || sendPending.current) return;
        if (attempt.current?.text !== words || attempt.current.files !== files)
            attempt.current = { commandId: crypto.randomUUID(), text: words, files, binary, uploads: [] };
        const current = attempt.current;
        if (!current.binary && files.reduce((total, file) => total + file.size, 0) > BACKEND_CHAT_ATTACHMENT_BYTES) {
            setError('Update the enrolled machine to send larger attachments');
            return;
        }
        sendPending.current = true;
        setSending(true);
        setError('');
        try {
            const path = chatPath(chat);
            if (current.binary) {
                for (const file of files.slice(current.uploads.length)) {
                    if (!mounted.current) return;
                    const upload = await backends.upload<BackendChatUpload>(
                        connection.id,
                        `${path}/uploads?name=${encodeURIComponent(file.name)}`,
                        file
                    );
                    current.uploads.push(upload.id);
                }
            }
            const attachments =
                !current.binary && files.length ? await Promise.all(files.map(encodeAttachment)) : undefined;
            if (!mounted.current) return;
            await backends.request<BackendChatCommand>(connection.id, 'POST', `${path}/messages`, {
                commandId: current.commandId,
                text: words,
                ...(attachments && { attachments }),
                ...(current.uploads.length > 0 && { uploadIds: current.uploads }),
            });
            if (!mounted.current) return;
            attempt.current = undefined;
            setText('');
            setFiles([]);
        } catch (failure) {
            if (mounted.current) setError(failureText(failure));
        } finally {
            sendPending.current = false;
            if (mounted.current) setSending(false);
        }
    };

    return (
        <div
            className={styles.reply}
            onDragOver={event => {
                if (event.dataTransfer.types.includes('Files')) event.preventDefault();
            }}
            onDrop={event => {
                if (!event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                if (sendPending.current || !event.dataTransfer.files.length) return;
                const incoming = Array.from(event.dataTransfer.files);
                if (incoming.some(file => !file.size || !file.name.trim() || file.name.length > 200)) {
                    setError('Attachments must have a name and contain data');
                    return;
                }
                const { accepted, refusals } = admitFiles(files, incoming);
                const next = [...files, ...accepted];
                if (!binary && next.reduce((total, file) => total + file.size, 0) > BACKEND_CHAT_ATTACHMENT_BYTES) {
                    setError('Update the enrolled machine to send larger attachments');
                    return;
                }
                if (accepted.length) setFiles(next);
                setError(refusals.join(' '));
            }}
        >
            {files.length > 0 && (
                <div className={styles.controls}>
                    {files.map((file, index) => (
                        <Button
                            key={`${index}:${file.name}`}
                            size="sm"
                            variant="bordered"
                            aria-label={`Remove attachment ${file.name}`}
                            isDisabled={sending}
                            onPress={() => {
                                setFiles(current => current.filter((_, i) => i !== index));
                                setError('');
                            }}
                        >
                            {file.name} ×
                        </Button>
                    ))}
                </div>
            )}
            <div className={styles.controls}>
                <Textarea
                    aria-label="Message"
                    placeholder={`Message on ${machineName}`}
                    className={styles.field}
                    value={text}
                    isReadOnly={sending}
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
                    isDisabled={sending || (!text.trim() && !files.length)}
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
