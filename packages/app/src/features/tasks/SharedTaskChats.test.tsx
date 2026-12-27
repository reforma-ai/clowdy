// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { settle } from '../remote/testing';
import { SharedTaskChats } from './SharedTaskChats';

import type { BackendTaskChatActivity } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';
import type { DeviceChatResolver } from './sharedChatResolvers';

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
    it('shows limited activity for a chat unavailable on this device', async () => {
        const source = {
            taskChats: vi.fn(async () => activity),
            memberName: (userId: string) => (userId === 'user_max' ? 'You' : 'Bob'),
        } as unknown as BackendTaskSource;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<SharedTaskChats taskId="tsk_1" source={source} />));
            await settle();
            expect(source.taskChats).toHaveBeenCalledWith('tsk_1');
            const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
            expect(rows).toHaveLength(2);
            expect(rows[0].textContent).toContain('Chat unavailable');
            expect(rows[0].textContent).toContain('Bob');
            expect(rows[0].textContent).toContain('Working');
            expect(rows[0].querySelector('svg[data-provider], [aria-label="Private"]')).toBeNull();
            expect(rows[1].textContent).toContain('Team work');
            await act(async () => rows[0].click());
            await act(async () => rows[1].click());
            expect(container.querySelector('[aria-selected], a')).toBeNull();
        } finally {
            act(() => root.unmount());
            container.remove();
        }
    });

    it('shows provider marks and opens chats on any device through one machineId resolver', async () => {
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
        } as unknown as BackendTaskSource;
        const onOpenDeviceChat = vi.fn();
        const localOnly: DeviceChatResolver = (machineId, chatId) =>
            machineId === 'machine_here' && chatId === 'chat_local'
                ? { title: 'Footer fix', engine: 'codex', canOpen: true }
                : undefined;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <SharedTaskChats
                        taskId="tsk_1"
                        source={source}
                        onOpenDeviceChat={onOpenDeviceChat}
                        chatOf={localOnly}
                    />
                )
            );
            await settle();
            const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
            expect(rows[0].textContent).toContain('Footer fix');
            expect(rows[0].querySelector('svg[data-provider="codex"]')).not.toBeNull();
            expect(rows[1].textContent).toContain('Chat unavailable');
            await act(async () => rows[1].click());
            expect(onOpenDeviceChat).not.toHaveBeenCalled();
            await act(async () => rows[0].click());
            expect(onOpenDeviceChat).toHaveBeenCalledWith('machine_here', 'chat_local');

            // Both devices resolve and open through the same resolver and handler.
            const bothDevices: DeviceChatResolver = (machineId, chatId) => {
                if (machineId === 'machine_here' && chatId === 'chat_local')
                    return { title: 'Footer fix', engine: 'codex', canOpen: true };
                if (machineId === 'machine_other' && chatId === 'chat_elsewhere')
                    return { title: 'Studio chat', engine: 'claude', canOpen: true };
                return undefined;
            };
            await act(async () =>
                root.render(
                    <SharedTaskChats
                        taskId="tsk_1"
                        source={source}
                        onOpenDeviceChat={onOpenDeviceChat}
                        chatOf={bothDevices}
                    />
                )
            );
            await settle();
            const updatedRows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
            expect(updatedRows[1].textContent).toContain('Studio chat');
            expect(updatedRows[1].querySelector('svg[data-provider="claude"]')).not.toBeNull();
            await act(async () => updatedRows[1].click());
            expect(onOpenDeviceChat).toHaveBeenCalledWith('machine_other', 'chat_elsewhere');
        } finally {
            act(() => root.unmount());
            container.remove();
        }
    });
});
