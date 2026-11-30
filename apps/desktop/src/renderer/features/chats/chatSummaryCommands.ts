import type { Command } from '../../hotkeys';

export const CHAT_SUMMARY_COMMAND = 'chat.summary';
export const CHAT_SUMMARY_SCOPE = 'chat';

/** Option+I uses the physical I key, including its dead-key accent on macOS. */
export function chatSummaryCommands(toggle: () => void, focus: () => boolean = () => true): Command[] {
    return [
        {
            id: CHAT_SUMMARY_COMMAND,
            title: 'Toggle chat summary',
            group: 'Chats',
            keys: { mac: 'Alt+KeyI', win: 'Control+Shift+u' },
            scope: CHAT_SUMMARY_SCOPE,
            inInputs: true,
            inOverlays: true,
            macDeadKey: true,
            focus,
            handler: toggle,
        },
    ];
}
