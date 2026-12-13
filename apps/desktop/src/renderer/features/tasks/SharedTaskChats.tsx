import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListItem } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { EyeOff } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useState } from 'react';

import { StatusDot } from '../../shared';
import { taskChatActivityRows } from '../backends/taskChatActivity';
import { POLL_INTERVAL_MS } from '../backends/taskSource';
import { InlineRetry, Section } from './DetailSections';
import styles from './DetailSections.module.css';

import type { BackendTaskChatActivity } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

/**
 * The chats working on a task of a shared Space, read from the backend while the task is open. Another
 * member's private chat is listed as `Private chat` with who works in it and how far, and nothing more: the backend sends no title,
 * message or history of it.
 */
export const SharedTaskChats = observer(function SharedTaskChats({
    taskId,
    source,
    onOpenLocal,
    localChatOf,
    onOpenRemote,
    remoteChatOf,
}: {
    taskId: string;
    source: BackendTaskSource;
    /** Opens the member's own local chat of this computer. */
    onOpenLocal?: (localChatId: string) => void;
    /** Finds the member's own local chat on this computer: its title never comes from the backend. */
    localChatOf?: (machineId: string, localChatId: string) => { title: string } | undefined;
    /** Opens the member's own chat hosted on an enrolled remote machine. */
    onOpenRemote?: (machineId: string, chatId: string) => void;
    /** Resolves an own chat hosted on another enrolled machine. */
    remoteChatOf?: (machineId: string, localChatId: string) => { title?: string; canOpen: boolean } | undefined;
}) {
    const [state, setState] = useState<{ taskId: string; activity?: BackendTaskChatActivity[]; error?: string }>({
        taskId,
    });
    const [attempt, setAttempt] = useState(0);
    const retry = useCallback(() => setAttempt(value => value + 1), []);

    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        setState(current => (current.taskId === taskId ? current : { taskId }));
        const read = async () => {
            try {
                const activity = await source.taskChats(taskId);
                if (active) setState({ taskId, activity });
            } catch (failure) {
                // What was read stays shown; a failure before the first read says so.
                if (active)
                    setState(current =>
                        current.taskId === taskId && current.activity
                            ? current
                            : { taskId, error: failure instanceof Error ? failure.message : String(failure) }
                    );
            } finally {
                if (active) timer = setTimeout(() => void read(), POLL_INTERVAL_MS);
            }
        };
        void read();
        return () => {
            active = false;
            clearTimeout(timer);
        };
        // `attempt` reads again at once after a failure.
    }, [source, taskId, attempt]);

    const current = state.taskId === taskId ? state : { taskId };
    if (current.error && !current.activity)
        return (
            <Section title={m.desktop_workspace_chats()}>
                <InlineRetry message="Couldn't read the chats of this task" onRetry={retry} />
            </Section>
        );
    const rows = taskChatActivityRows(current.activity ?? [], userId => source.memberName(userId), {
        localChatOf,
        remoteChatOf,
        machineName: machineId => source.machineNames.get(machineId),
    });
    if (rows.length === 0) return null;

    return (
        <Section title={m.desktop_workspace_chats()} count={rows.length}>
            <GridList aria-label={m.desktop_workspace_task_chats()} className={styles.rows}>
                {rows.map(row => (
                    <GridListItem
                        key={row.key}
                        id={row.key}
                        text={row.title}
                        textValue={`${row.title}, ${row.who}, ${row.status}`}
                        icon={row.private ? <EyeOff aria-label={m.desktop_workspace_private()} /> : undefined}
                        description={
                            row.where && row.remote
                                ? `${row.who}, ${row.where}`
                                : row.localChatId || row.chatId
                                  ? row.who
                                  : row.where
                                    ? `${row.who}, ${row.where}`
                                    : `${row.who}, only they can open it`
                        }
                        onAction={
                            row.remote && row.machineId && row.localChatId && onOpenRemote
                                ? () => onOpenRemote(row.machineId!, row.localChatId!)
                                : !row.remote && row.localChatId && onOpenLocal
                                  ? () => onOpenLocal(row.localChatId!)
                                  : undefined
                        }
                        endAffix={
                            <Chip
                                tone="neutral"
                                shape="pill"
                                icon={<StatusDot tone={row.claim ? 'accent' : 'neutral'} />}
                                title={row.claim ? 'Working on this task' : undefined}
                            >
                                {row.status}
                            </Chip>
                        }
                    />
                ))}
            </GridList>
        </Section>
    );
});
