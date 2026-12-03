import type { Command } from '../hotkeys';

export function selectionReplyCommand(scope: string, handler: () => void): Command {
    return {
        id: `${scope}.reply`,
        title: 'Reply to selected text',
        group: 'Chats',
        keys: '$mod+i',
        scope,
        handler,
    };
}
