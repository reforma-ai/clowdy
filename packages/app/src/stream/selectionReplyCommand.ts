import * as m from '@clowdy/i18n/messages';

import type { Command } from '../hotkeys';

export function selectionReplyCommand(scope: string, handler: () => void): Command {
    return {
        id: `${scope}.reply`,
        title: m.desktop_conversation_reply_to_selection(),
        group: 'Chats',
        keys: '$mod+i',
        scope,
        handler,
    };
}
