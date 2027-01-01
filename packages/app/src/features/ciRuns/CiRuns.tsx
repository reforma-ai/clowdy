import { isBusyRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useChatStream, useProjectState, useRootStore } from '../../stores';
import { ComposerBanner } from '../chats/ComposerBanner';
import { perform } from '../chats/commands';
import { CiRunRow } from './CiRunRow';
import styles from './CiRuns.module.css';
import { fixRequest } from './ciRun';
import { collapseCardViews } from './ciRunMemory';
import { rerunCi } from './rerunCi';
import { useCiRuns } from './useCiRuns';

import type { Chat, ChatCiRun, ChatId, Run } from '@clowdy/protocol';

/** The CI the chat follows, in a single card at the end of the conversation while the agent is at rest. */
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
    const runs = useCiRuns(project.id, chat.id);
    const stream = useChatStream(chat);
    const liveUserMessages = stream?.liveUserMessageCount ?? 0;
    const queueKey = (chat.queue ?? []).map(entry => entry.id).join('\0');
    const [graphOf, setGraphOf] = useState<string>();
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

    const fix = async (ci: ChatCiRun) => {
        const result = await perform(root, { type: 'chat.send', chatId: chat.id, text: fixRequest(ci) });
        if (result.ok) {
            collapseCardViews(runsRef.current.map(item => item.id));
            setCollapseSignal(count => count + 1);
        }
        return result;
    };
    const rerun = (ci: ChatCiRun) => rerunCi(() => transport.rerunChatCi(project.id, chat.id, ci.id));

    // Under an agent at work the card would hang below the live activity, and a fix would only wait for its turn.
    const isAway = run !== undefined && isBusyRunStatus(run.status);
    // A graph that is open in its window stays there, while its card waits out of sight.
    if (runs.length === 0 || (isAway && !runs.some(ci => ci.id === graphOf))) return null;

    return (
        // Keep the CI card clear of the composer banners' adjacent-banner layout.
        <div hidden={isAway}>
            <ComposerBanner bannerBlock="ci" className={styles.card}>
                {runs.map(ci => (
                    <CiRunRow
                        key={ci.id}
                        run={ci}
                        collapseSignal={collapseSignal}
                        onGraphOpenChange={(id, isOpen) => setGraphOf(isOpen ? id : undefined)}
                        onFix={writable && ci.state === 'failed' ? () => fix(ci) : undefined}
                        onRerun={writable && ci.canRerun ? () => rerun(ci) : undefined}
                    />
                ))}
            </ComposerBanner>
        </div>
    );
});
