import { isBusyRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useChatStream, useProjectState, useRootStore } from '../../stores';
import { perform } from '../chats/commands';
import { CiRunCard } from './CiRunCard';
import { fixRequest } from './ciRun';
import { collapseCardViews } from './ciRunMemory';
import { rerunCi } from './rerunCi';
import { useCiRuns } from './useCiRuns';

import type { Chat, ChatCiRun, ChatId, Run } from '@clowdy/protocol';

/** The CI the chat follows, one card each, at the end of the conversation. */
export const CiRuns = observer(function CiRuns({
    chat,
    run,
    writable,
}: {
    chat: Chat;
    run: Run | undefined;
    writable: boolean;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = usePlaceTransport();
    const runs = useCiRuns(chat.id);
    const stream = useChatStream(chat);
    const liveUserMessages = stream?.liveUserMessageCount ?? 0;
    const queueKey = (chat.queue ?? []).map(entry => entry.id).join('\0');
    const [collapseSignal, setCollapseSignal] = useState(0);
    const tracker = useRef<{
        chatId: ChatId;
        runId: string | undefined;
        liveUserMessages: number;
        queueIds: Set<string>;
    }>({
        chatId: chat.id,
        runId: stream?.runId,
        liveUserMessages,
        queueIds: new Set((chat.queue ?? []).map(entry => entry.id)),
    });
    const runsRef = useRef(runs);
    runsRef.current = runs;

    useEffect(() => {
        const currentQueueIds = queueKey ? queueKey.split('\0') : [];
        const previous = tracker.current;

        if (previous.chatId !== chat.id) {
            tracker.current = {
                chatId: chat.id,
                runId: stream?.runId,
                liveUserMessages,
                queueIds: new Set(currentQueueIds),
            };
            return;
        }

        const startedRun = previous.runId === undefined && stream?.runId !== undefined;
        const newLiveMessage = previous.runId === stream?.runId && liveUserMessages > previous.liveUserMessages;
        const newQueuedMessage = currentQueueIds.some(id => !previous.queueIds.has(id));

        tracker.current = {
            chatId: chat.id,
            runId: stream?.runId,
            liveUserMessages,
            queueIds: new Set(currentQueueIds),
        };

        if (startedRun || newLiveMessage || newQueuedMessage) {
            collapseCardViews(runsRef.current.map(ci => ci.id));
            setCollapseSignal(count => count + 1);
        }
    }, [chat.id, stream?.runId, liveUserMessages, queueKey]);

    // An agent at work may be on it already, and would get the request only after its turn.
    const canFix = writable && !(run && isBusyRunStatus(run.status));

    const fix = async (ci: ChatCiRun) => {
        const result = await perform(root, { type: 'chat.send', chatId: chat.id, text: fixRequest(ci) });
        if (result.ok) {
            collapseCardViews(runsRef.current.map(item => item.id));
            setCollapseSignal(count => count + 1);
        }
        return result;
    };
    const rerun = (ci: ChatCiRun) => rerunCi(() => transport.rerunChatCi(project.id, chat.id, ci.id));

    return runs.map(ci => (
        <CiRunCard
            key={ci.id}
            run={ci}
            collapseSignal={collapseSignal}
            onFix={canFix && ci.state === 'failed' ? () => fix(ci) : undefined}
            onRerun={writable && ci.canRerun ? () => rerun(ci) : undefined}
        />
    ));
});
