import { formatList } from './lists';
import { detailedResult, formatMessage } from './shared';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

export function formatChat(context: FormatContext): ClowdyActivity | undefined {
    const { operation, args, value } = context;
    const result = detailedResult(value);
    if (operation === 'read' && (Array.isArray(value.messages) || typeof value.fragment === 'string'))
        return result('Read chat', typeof value.title === 'string' ? value.title : args[0]);
    if (operation === 'find' && Array.isArray(value.matches)) return result('Searched chat', args[0]);
    if (operation === 'field' && typeof value.text === 'string' && typeof value.field === 'string')
        return result('Read chat field', args[0]);
    if (operation === 'search' && Array.isArray(value.chats)) return formatList(context, 'chats');
    if (operation === 'tell') return formatMessage('chat', context);
    return undefined;
}
