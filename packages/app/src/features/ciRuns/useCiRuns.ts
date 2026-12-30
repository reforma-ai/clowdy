import { useEffect, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { rootChatIdOf } from '../changes/chatPullRequests';
import { rememberCiRuns, rememberedCiRuns } from './ciRunMemory';

import type { ChatCiRun, ChatId, ProjectId } from '@clowdy/protocol';

const NONE: readonly ChatCiRun[] = [];

/**
 * The CI the chat follows, read again when the daemon says it changed and when the device of the chat is back. A failed read keeps the last one, and a device whose daemon does not follow CI
 * has none.
 */
export function useCiRuns(projectId: ProjectId, chatId: ChatId | undefined): readonly ChatCiRun[] {
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = root.projectState(projectId);
    const rootId = rootChatIdOf(project, chatId) ?? chatId;
    const revision = rootId ? (project?.chatCiRevision(rootId) ?? 0) : 0;
    const daemonId = root.resolveDaemonId({ projectId, chatId: rootId });
    // The feed may go on after a drop without a new snapshot, so a read that failed meanwhile is asked again here.
    const connected =
        root.daemons.entryOf(daemonId)?.status === 'connected' &&
        root.daemons.sessions.get(daemonId)?.syncStatus === 'connected';
    const [read, setRead] = useState<{ transport: typeof transport; chatId: ChatId; runs: readonly ChatCiRun[] }>();

    useEffect(() => {
        if (!chatId) return;

        let active = true;

        transport.getChatCi(projectId, chatId).then(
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
    }, [transport, projectId, chatId, revision, connected]);

    if (!chatId) return NONE;

    return read?.transport === transport && read.chatId === chatId
        ? read.runs
        : (rememberedCiRuns(transport, chatId) ?? NONE);
}
