import { useEffect, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { rootChatIdOf } from '../changes/chatPullRequests';
import { rememberCiRuns, rememberedCiRuns } from './ciRunMemory';

import type { ChatCiRun, ChatId } from '@clowdy/protocol';

const NONE: readonly ChatCiRun[] = [];

/**
 * The CI the chat follows, read again when the daemon says it changed and when the device of the chat is back. A failed read keeps the last one, and a device whose daemon does not follow CI
 * has none.
 */
export function useCiRuns(chatId: ChatId): readonly ChatCiRun[] {
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = useProjectState();
    const rootId = rootChatIdOf(project, chatId) ?? chatId;
    const revision = project.chatCiRevision(rootId);
    const daemonId = root.resolveDaemonId({ projectId: project.id, chatId: rootId });
    // The feed may go on after a drop without a new snapshot, so a read that failed meanwhile is asked again here.
    const connected =
        root.daemons.entryOf(daemonId)?.status === 'connected' &&
        root.daemons.sessions.get(daemonId)?.syncStatus === 'connected';
    const [read, setRead] = useState<{ transport: typeof transport; chatId: ChatId; runs: readonly ChatCiRun[] }>();

    useEffect(() => {
        let active = true;

        transport.getChatCi(project.id, chatId).then(
            ({ runs }) => {
                if (!active) return;
                rememberCiRuns(transport, chatId, runs);
                setRead({ transport, chatId, runs });
            },
            () => undefined
        );

        return () => {
            active = false;
        };
    }, [transport, project.id, chatId, revision, connected]);

    return read?.transport === transport && read.chatId === chatId
        ? read.runs
        : (rememberedCiRuns(transport, chatId) ?? NONE);
}
