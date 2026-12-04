// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';

import { SideChatsStore } from './sideChatsStore';

beforeEach(() => localStorage.clear());

describe('side chat tabs', () => {
    it('keeps tabs and the selected chat across reopening, independently for each space', () => {
        const first = new SideChatsStore('first');
        first.add('chat-1');
        first.add('chat-2');
        first.select('chat-1');
        first.setDocked(true);

        const restored = new SideChatsStore('first');
        const other = new SideChatsStore('other');
        expect({ tabs: restored.tabs, selected: restored.selected, docked: restored.docked }).toEqual({
            tabs: ['chat-1', 'chat-2'],
            selected: 'chat-1',
            docked: true,
        });
        expect(other.tabs).toEqual([]);

        restored.close('chat-1');
        expect({ tabs: restored.tabs, selected: restored.selected }).toEqual({ tabs: ['chat-2'], selected: 'chat-2' });
        const afterRestart = new SideChatsStore('first');
        expect({ chats: afterRestart.chats, tabs: afterRestart.tabs }).toEqual({
            chats: ['chat-1', 'chat-2'],
            tabs: ['chat-2'],
        });
        afterRestart.add('chat-1');
        expect({ tabs: afterRestart.tabs, selected: afterRestart.selected }).toEqual({
            tabs: ['chat-2', 'chat-1'],
            selected: 'chat-1',
        });
    });

    it('does not reopen the window when a pending creation finishes after it was closed', () => {
        const store = new SideChatsStore('space');
        store.start();
        store.toggle();
        store.add('chat-1', false);
        store.finish();

        expect({ visible: store.visible, pending: store.pending, selected: store.selected }).toEqual({
            visible: false,
            pending: 0,
            selected: 'chat-1',
        });
    });

    it('keeps the selected tab when a pending creation finishes after a later selection', () => {
        const store = new SideChatsStore('space');
        store.add('existing');
        const pending = store.start();
        store.select('existing');
        store.add('created', false, store.isCurrentSelection(pending));
        store.finish();

        expect({ tabs: store.tabs, selected: store.selected }).toEqual({
            tabs: ['existing', 'created'],
            selected: 'existing',
        });
    });

    it('keeps the most recent creation selected if an older one finishes later', () => {
        const store = new SideChatsStore('space');
        const earlier = store.start();
        const later = store.start();
        store.add('later', false, store.isCurrentSelection(later));
        store.finish();
        store.add('earlier', false, store.isCurrentSelection(earlier));
        store.finish();

        expect({ tabs: store.tabs, selected: store.selected }).toEqual({
            tabs: ['later', 'earlier'],
            selected: 'later',
        });
    });
});
