// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubSetup, SETUP_REQUEST } from './GitHubSetup';
import { forgetGitHubSetupMemory, resetGitHubSetupAttempts } from './githubSetupAttempt';

import type { PlaceFacts } from './gitFacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
    command: vi.fn(),
    openChat: vi.fn(),
    refresh: vi.fn(),
    choice: { engine: 'codex' } as { engine: string } | undefined,
}));
vi.mock('../../stores', () => ({
    useRootStore: () => ({
        command: mocks.command,
        transport: {},
        projectState: () => ({ project: { settings: {} }, chats: new Map([['new-chat', {}]]) }),
        ui: { forProject: () => ({ openChat: mocks.openChat }) },
    }),
}));
vi.mock('../chats/useModelChoice', () => ({ useModelChoice: () => ({ choice: mocks.choice }) }));
vi.mock('./gitFacts', () => ({ gitFactsOf: () => ({ refresh: mocks.refresh }) }));

let container: HTMLDivElement;
let root: Root;
const facts = {
    key: { projectId: 'remote-space', folderId: 'remote-folder', workspaceId: 'worktree' },
    access: 'no_gh',
    pullRequest: { loading: false },
} as PlaceFacts;
const render = async (value = facts) => act(async () => root.render(<GitHubSetup facts={value} />));
const button = (text: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.includes(text))!;
const press = async (text: string) =>
    act(async () => {
        button(text).click();
    });

beforeEach(() => {
    resetGitHubSetupAttempts();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mocks.choice = { engine: 'codex' };
    mocks.command.mockReset();
    mocks.openChat.mockReset();
    mocks.refresh.mockReset();
});
afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('GitHub setup', () => {
    it('starts a separate chat in the space and asks about the daemon machine', async () => {
        mocks.command
            .mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } })
            .mockResolvedValueOnce({ ok: true, data: {} });
        await render();
        await press('Ask an agent');
        expect(mocks.command.mock.calls[0][0]).toMatchObject({
            type: 'chat.create',
            projectId: 'remote-space',
            folderId: 'remote-folder',
            engine: 'codex',
        });
        expect(mocks.command.mock.calls[1][0]).toMatchObject({
            type: 'chat.send',
            chatId: 'new-chat',
            text: SETUP_REQUEST,
        });
        expect(SETUP_REQUEST).toMatch(/machine running the Clowdy daemon/);
        expect(SETUP_REQUEST).toMatch(/passwords or tokens/);
        expect(mocks.openChat).toHaveBeenCalledWith('new-chat');
    });
    it('offers recheck for signed-out access and keeps the place', async () => {
        await render({ ...facts, access: 'not_signed_in' } as PlaceFacts);
        expect(container.textContent).toContain('not signed in');
        await press('Recheck GitHub');
        expect(mocks.refresh).toHaveBeenCalledWith(facts.key);
    });
    it('does not create a chat without an available agent', async () => {
        mocks.choice = undefined;
        await render();
        expect(button('Ask an agent').disabled).toBe(true);
        expect(container.textContent).toContain('Settings');
        expect(mocks.command).not.toHaveBeenCalled();
    });
    it('guards duplicate clicks while creation is pending', async () => {
        let finish!: (value: unknown) => void;
        mocks.command
            .mockReturnValueOnce(
                new Promise(resolve => {
                    finish = resolve;
                })
            )
            .mockResolvedValueOnce({ ok: true, data: {} });
        await render();
        await press('Ask an agent');
        await press('Ask an agent');
        expect(mocks.command).toHaveBeenCalledTimes(1);
        await act(async () => finish({ ok: true, data: { chat: { id: 'new-chat' } } }));
        expect(mocks.command).toHaveBeenCalledTimes(2);
    });
    it('reports failure and retries a refused send in the same chat', async () => {
        mocks.command
            .mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } })
            .mockResolvedValueOnce({ ok: false, requestId: 'refused', error: { message: 'Agent unavailable' } })
            .mockResolvedValueOnce({ ok: true, data: {} });
        await render();
        await press('Ask an agent');
        expect(container.textContent).toContain('Agent unavailable');
        expect(mocks.openChat).not.toHaveBeenCalled();
        await press('Ask an agent');
        expect(mocks.command.mock.calls.map(call => call[0].type)).toEqual(['chat.create', 'chat.send', 'chat.send']);
        expect(mocks.command.mock.calls[1][0].requestId).not.toBe(mocks.command.mock.calls[2][0].requestId);
        expect(mocks.openChat).toHaveBeenCalledWith('new-chat');
    });
    it('reuses the request id after a lost connection', async () => {
        mocks.command
            .mockResolvedValueOnce({ ok: false, requestId: 'unsent', error: { message: 'Disconnected' } })
            .mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } })
            .mockResolvedValueOnce({ ok: true, data: {} });
        await render();
        await press('Ask an agent');
        await press('Ask an agent');
        expect(mocks.command.mock.calls[0][0].requestId).toBe(mocks.command.mock.calls[1][0].requestId);
    });
    it('does not start a second setup when the control unmounts during a lost answer', async () => {
        let finish!: (value: unknown) => void;
        mocks.command.mockReturnValueOnce(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        await render();
        await press('Ask an agent');
        const createId = mocks.command.mock.calls[0][0].requestId as string;
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        expect(button('Ask an agent').disabled).toBe(true);
        await press('Ask an agent');
        expect(mocks.command).toHaveBeenCalledTimes(1);
        await act(async () => finish({ ok: false, requestId: 'unsent', error: { message: 'Disconnected' } }));
        await press('Ask an agent');
        expect(mocks.command.mock.calls[1][0]).toMatchObject({ type: 'chat.create', requestId: createId });
    });
    it('sends into the created chat when the control unmounts before send settles', async () => {
        let finish!: (value: unknown) => void;
        mocks.command.mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } }).mockReturnValueOnce(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        await render();
        await press('Ask an agent');
        const sendId = mocks.command.mock.calls[1][0].requestId as string;
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        await press('Ask an agent');
        expect(mocks.command).toHaveBeenCalledTimes(2);
        await act(async () => finish({ ok: false, requestId: 'unsent', error: { message: 'Disconnected' } }));
        mocks.command.mockResolvedValueOnce({ ok: true, data: {} });
        await press('Ask an agent');
        expect(mocks.command.mock.calls.map(call => call[0].type)).toEqual(['chat.create', 'chat.send', 'chat.send']);
        expect(mocks.command.mock.calls[2][0]).toMatchObject({
            chatId: 'new-chat',
            requestId: sendId,
            text: SETUP_REQUEST,
        });
        expect(mocks.openChat).toHaveBeenCalledWith('new-chat');
    });
    it('starts over when the stored attempt cannot be read', async () => {
        mocks.command.mockResolvedValueOnce({
            ok: false,
            requestId: 'unsent',
            error: { message: 'Disconnected' },
        });
        await render();
        await press('Ask an agent');
        const createId = mocks.command.mock.calls[0][0].requestId as string;
        const stored = Object.keys(localStorage).find(name => name.startsWith('clowdy:github-setup:'));
        expect(stored).toBeDefined();
        localStorage.setItem(stored!, '{"createId":1}');
        forgetGitHubSetupMemory();
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        mocks.command
            .mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } })
            .mockResolvedValueOnce({ ok: true, data: {} });
        await press('Ask an agent');
        expect(mocks.command.mock.calls[1][0].type).toBe('chat.create');
        expect(mocks.command.mock.calls[1][0].requestId).not.toBe(createId);
        expect(mocks.openChat).toHaveBeenCalledWith('new-chat');
    });
    it('reuses the stored request after a reload during a lost answer', async () => {
        mocks.command
            .mockResolvedValueOnce({ ok: false, requestId: 'unsent', error: { message: 'Disconnected' } })
            .mockResolvedValueOnce({ ok: true, data: { chat: { id: 'new-chat' } } })
            .mockResolvedValueOnce({ ok: true, data: {} });
        await render();
        await press('Ask an agent');
        const createId = mocks.command.mock.calls[0][0].requestId as string;
        forgetGitHubSetupMemory();
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        await press('Ask an agent');
        expect(mocks.command.mock.calls[1][0]).toMatchObject({ type: 'chat.create', requestId: createId });
        expect(mocks.command).toHaveBeenCalledTimes(3);
        expect(mocks.openChat).toHaveBeenCalledWith('new-chat');
    });
});
