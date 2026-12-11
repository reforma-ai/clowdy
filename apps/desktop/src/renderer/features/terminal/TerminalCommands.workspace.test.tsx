// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TerminalCommandsContent } from '../terminal/TerminalCommands';

vi.mock('../sidePanel/workspaceTarget', () => ({ useChatWorkspace: () => current.workspace }));
const current = vi.hoisted(() => ({ workspace: undefined as ChatWorkspaceScope | undefined }));

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it.each([false, true])(
    'lists and controls chat servers without opening localhost, scoped output present=%s',
    async matching => {
        const fixture = new FixtureTransport({ data: createFixtureData(), servers: { startDelayMs: 0 } });
        let terminalId: string | null = null;
        const startServer = vi.fn(async (...args: Parameters<typeof fixture.startServer>) => {
            const result = await fixture.startServer(...args);
            terminalId = result.terminalId;
            return result;
        });
        const stopServer = vi.fn(fixture.stopServer.bind(fixture));
        const chatServers = vi.fn(() => ({ listServers: fixture.listServers.bind(fixture), startServer, stopServer }));
        const sessionsOf = vi.fn(() => (matching && terminalId ? [{ id: terminalId }] : []));
        const select = vi.fn();
        const open = vi.spyOn(window, 'open');
        const workspace = {
            isAvailable: () => true,
            target: {
                projectId: FIXTURE_PROJECT_ID,
                spaceId: 'space',
                chatId: 'backend',
                bindingChatId: 'native',
                place: { folder: { id: 'fld_car_rental', path: '/remote' } },
                operations: ['chat-server-list', 'chat-server-start', 'chat-server-stop'],
                transport: { chatServers },
            },
            terminals: { reload: vi.fn(async () => {}), sessionsOf, select },
        } as unknown as ChatWorkspaceScope;
        current.workspace = workspace;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => {
                root.render(<TerminalCommandsContent place={workspace.target.place} close={() => {}} />);
            });
            expect(chatServers).toHaveBeenCalledWith('space', 'backend', {
                projectId: FIXTURE_PROJECT_ID,
                chatId: 'native',
                folderId: 'fld_car_rental',
                workspaceId: null,
            });
            await act(async () => {
                container.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
            });
            expect(startServer).toHaveBeenCalledTimes(1);
            expect(sessionsOf).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, 'fld_car_rental', undefined);
            if (matching) expect(select).toHaveBeenCalledWith({ id: terminalId });
            else {
                expect(select).not.toHaveBeenCalled();
                // Missing scoped output is refused without selecting another session
            }
            await act(async () => {
                container.querySelector<HTMLButtonElement>('[data-action="stop"]')!.click();
            });
            expect(stopServer).toHaveBeenCalledTimes(1);
            expect(open).not.toHaveBeenCalled();
            expect(container.querySelector('[data-action="open"]')).toBeNull();
        } finally {
            await act(async () => root.unmount());
            container.remove();
            open.mockRestore();
        }
    }
);
