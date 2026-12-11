// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { settle } from '../remote/testing';
import { SharedTaskChats } from './SharedTaskChats';

import type { BackendTaskChatActivity } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activity: BackendTaskChatActivity[] = [
    {
        readable: false,
        visibility: 'private',
        creatorUserId: 'user_bob',
        state: 'ready',
        runStatus: 'running',
        claim: true,
    },
    {
        readable: true,
        chatId: 'chat_team',
        title: 'Team work',
        machineId: 'machine_build',
        visibility: 'team',
        creatorUserId: 'user_max',
        state: 'ready',
        runStatus: null,
        claim: false,
        updatedAt: 1,
    },
];

describe('shared task chats', () => {
    it("lists another member's private chat without a title or a way in, and opens a readable one", async () => {
        const source = {
            taskChats: vi.fn(async () => activity),
            memberName: (userId: string) => (userId === 'user_max' ? 'You' : 'Bob'),
        } as unknown as BackendTaskSource;
        const onOpen = vi.fn();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<SharedTaskChats taskId="tsk_1" source={source} onOpen={onOpen} />));
            await settle();
            expect(source.taskChats).toHaveBeenCalledWith('tsk_1');
            const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
            expect(rows).toHaveLength(2);
            expect(rows[0].textContent).toContain('Private chat');
            expect(rows[0].textContent).toContain('Bob, only they can open it');
            expect(rows[0].textContent).toContain('Working');
            expect(rows[1].textContent).toContain('Team work');
            await act(async () => rows[0].click());
            expect(onOpen).not.toHaveBeenCalled();
            await act(async () => rows[1].click());
            expect(onOpen).toHaveBeenCalledWith('chat_team');
        } finally {
            act(() => root.unmount());
            container.remove();
        }
    });

    it("opens the member's own local chat of this computer, and leaves one of another machine without action", async () => {
        const own = (machineId: string): BackendTaskChatActivity => ({
            readable: false,
            visibility: 'private',
            creatorUserId: 'user_max',
            state: 'ready',
            runStatus: 'running',
            claim: false,
            local: true,
            localChat: { machineId, localChatId: machineId === 'machine_here' ? 'chat_local' : 'chat_elsewhere' },
        });
        const source = {
            taskChats: vi.fn(async () => [own('machine_here'), own('machine_other')]),
            memberName: () => 'You',
            machineNames: new Map([['machine_other', 'Studio Mac']]),
        } as unknown as BackendTaskSource;
        const onOpen = vi.fn();
        const onOpenLocal = vi.fn();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <SharedTaskChats
                        taskId="tsk_1"
                        source={source}
                        onOpen={onOpen}
                        onOpenLocal={onOpenLocal}
                        localChatOf={(machineId, id) =>
                            machineId === 'machine_here' && id === 'chat_local' ? { title: 'Footer fix' } : undefined
                        }
                    />
                )
            );
            await settle();
            const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
            expect(rows[0].textContent).toContain('Footer fix');
            expect(rows[1].textContent).toContain('Local chat');
            expect(rows[1].textContent).toContain('On Studio Mac');
            await act(async () => rows[1].click());
            expect(onOpenLocal).not.toHaveBeenCalled();
            await act(async () => rows[0].click());
            expect(onOpenLocal).toHaveBeenCalledWith('chat_local');
            expect(onOpen).not.toHaveBeenCalled();
        } finally {
            act(() => root.unmount());
            container.remove();
        }
    });
});
