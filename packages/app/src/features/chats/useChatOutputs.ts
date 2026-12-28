import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { displayError } from '../../shared/i18nDaemon';
import { useProjectState, useRootStore } from '../../stores';
import { rootChatIdOf } from '../changes/chatPullRequests';

import type { ChatId, ChatOutput } from '@clowdy/protocol';

const NONE: readonly ChatOutput[] = [];

/**
 * The outputs agents added to the chat or its threads, read again when the daemon says they changed and when the device of the chat is back. A failed read keeps the last ones, and a device whose daemon does not know outputs has
 * none: the list is a help, so neither says anything.
 */
export function useChatOutputs(chatId: ChatId): {
    outputs: readonly ChatOutput[];
    remove: (output: ChatOutput) => Promise<void>;
} {
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = useProjectState();
    const rootId = rootChatIdOf(project, chatId) ?? chatId;
    const revision = project.chatOutputsRevision(rootId);
    const daemonId = root.resolveDaemonId({ projectId: project.id, chatId: rootId });
    // The feed may go on after a drop without a new snapshot, so a read that failed meanwhile is asked again here.
    const connected =
        root.daemons.entryOf(daemonId)?.status === 'connected' &&
        root.daemons.sessions.get(daemonId)?.syncStatus === 'connected';
    const [read, setRead] = useState<{ transport: typeof transport; chatId: ChatId; outputs: readonly ChatOutput[] }>();

    useEffect(() => {
        let active = true;

        transport.getChatOutputs(project.id, rootId).then(
            ({ outputs }) => active && setRead({ transport, chatId: rootId, outputs }),
            () => undefined
        );

        return () => {
            active = false;
        };
    }, [transport, project.id, rootId, revision, connected]);

    const remove = useCallback(
        async ({ id }: ChatOutput) => {
            try {
                await transport.removeChatOutput(project.id, rootId, id);
                setRead(held => held && { ...held, outputs: held.outputs.filter(output => output.id !== id) });
            } catch (error) {
                toast.error({ title: m.desktop_output_remove_failed(), message: displayError(error) });
            }
        },
        [transport, project.id, rootId]
    );

    return { outputs: read?.transport === transport && read.chatId === rootId ? read.outputs : NONE, remove };
}
