import { isBusyRunStatus } from '@clowdy/protocol';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { perform } from '../chats/commands';
import { CiRunCard } from './CiRunCard';
import { fixRequest } from './ciRun';
import { rerunCi } from './rerunCi';
import { useCiRuns } from './useCiRuns';

import type { Chat, ChatCiRun, Run } from '@clowdy/protocol';

/** The CI the chat follows, one card each, at the end of the conversation. */
export function CiRuns({ chat, run, writable }: { chat: Chat; run: Run | undefined; writable: boolean }) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = usePlaceTransport();
    const runs = useCiRuns(chat.id);
    // An agent at work may be on it already, and would get the request only after its turn.
    const canFix = writable && !(run && isBusyRunStatus(run.status));

    const fix = (ci: ChatCiRun) => perform(root, { type: 'chat.send', chatId: chat.id, text: fixRequest(ci) });
    const rerun = (ci: ChatCiRun) => rerunCi(() => transport.rerunChatCi(project.id, chat.id, ci.id));

    return runs.map(ci => (
        <CiRunCard
            key={ci.id}
            run={ci}
            onFix={canFix && ci.state === 'failed' ? () => fix(ci) : undefined}
            onRerun={writable && ci.canRerun ? () => rerun(ci) : undefined}
        />
    ));
}
