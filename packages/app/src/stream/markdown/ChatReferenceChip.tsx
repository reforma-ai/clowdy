import { Chip } from '@clowdy/components/Chip';
import { use } from 'react';

import { AgentMark } from '../../features/agents/AgentMark';
import { StreamLinksContext } from '../StreamLinks';
import { useSelectionPress } from './selectionPress';

import type { Chat, EngineId } from '@clowdy/protocol';

/** A chat referenced in a message, using its current title rather than the stored ID. */
export function ChatReferenceChip({ chat }: { chat: Pick<Chat, 'id' | 'title'> & { engine?: EngineId } }) {
    const { onOpenChat } = use(StreamLinksContext);
    const { onPressStart, isSelectionPress } = useSelectionPress();

    return (
        <Chip
            icon={<AgentMark engine={chat.engine} size={12} />}
            tooltip={onOpenChat ? chat.title : undefined}
            onPressStart={onPressStart}
            onPress={onOpenChat ? event => !isSelectionPress(event) && onOpenChat(chat.id) : undefined}
        >
            {chat.title}
        </Chip>
    );
}
