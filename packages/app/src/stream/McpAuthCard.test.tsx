// @vitest-environment happy-dom
import { Mcp } from '@clowdy/icons/14';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type McpAuthBody, McpAuthCard, type McpSignInAttempt } from './McpAuthCard';
import { turnMarks } from './turnMarks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const authItem = (fields: Partial<McpAuthBody> = {}): McpAuthBody => ({
    kind: 'mcp_auth',
    authId: 'mcp_1',
    serverId: 'srv_reforma',
    serverName: 'reforma',
    url: 'https://mcp.reforma.dev/mcp',
    scope: 'space',
    projectId: 'prj_1',
    spaceName: 'Crypto',
    machine: 'macbook-pro',
    state: 'pending',
    ...fields,
});

const draw = (
    fields?: Partial<McpAuthBody>,
    options: { onSignIn?: (auth: McpAuthBody) => McpSignInAttempt; canSignIn?: boolean } = {}
) => act(async () => root.render(<McpAuthCard auth={authItem(fields)} {...options} />));

const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')];
const button = (label: string) => buttons().find(candidate => candidate.textContent === label);

describe('McpAuthCard', () => {
    it('renders the MCP icon, server name, URL, scope, machine, and Sign in button when pending', async () => {
        const onSignIn = vi.fn();
        await draw({}, { onSignIn, canSignIn: true });

        const expected = document.createElement('div');
        expected.innerHTML = renderToStaticMarkup(<Mcp />);
        expect(container.querySelector('svg')?.innerHTML).toBe(expected.querySelector('svg')!.innerHTML);
        expect(container.textContent).toContain('Sign in to reforma');
        expect(container.textContent).toContain('https://mcp.reforma.dev/mcp');
        expect(container.textContent).toContain('Space: Crypto');
        expect(container.textContent).toContain('macbook-pro');
        expect(button('Sign in')).toBeDefined();
        expect(onSignIn).not.toHaveBeenCalled();
    });

    it('shows Global scope for global MCP servers', async () => {
        await draw(
            { scope: 'global', projectId: undefined, spaceName: undefined },
            { onSignIn: vi.fn(), canSignIn: true }
        );

        expect(container.textContent).toContain('Global');
    });

    it('shows in-progress browser hint and Cancel button while signing in, and cancels cleanly', async () => {
        const cancel = vi.fn();
        const { promise, resolve } = Promise.withResolvers<void>();
        const onSignIn = vi.fn(() => ({ done: promise, cancel }));

        await draw({}, { onSignIn, canSignIn: true });
        await act(async () => {
            button('Sign in')!.click();
        });

        expect(onSignIn).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Complete sign-in in your browser');
        expect(button('Cancel')).toBeDefined();

        await act(async () => {
            button('Cancel')!.click();
        });

        expect(cancel).toHaveBeenCalledTimes(1);
        expect(container.textContent).not.toContain('Complete sign-in in your browser');
        expect(button('Sign in')?.disabled).toBe(false);

        resolve();
        await act(async () => {
            await promise;
        });
    });

    it('displays an inline error without a trailing period when sign-in fails and allows retry', async () => {
        const onSignIn = vi
            .fn<() => McpSignInAttempt>()
            .mockImplementationOnce(() => ({
                done: Promise.reject(new Error('Authorization was cancelled.')),
                cancel: vi.fn(),
            }))
            .mockImplementationOnce(() => ({
                done: Promise.resolve(),
                cancel: vi.fn(),
            }));

        await draw({}, { onSignIn, canSignIn: true });
        await act(async () => {
            button('Sign in')!.click();
        });

        expect(container.textContent).toContain('Authorization was cancelled');
        expect(container.textContent).not.toContain('Authorization was cancelled.');

        await act(async () => {
            button('Sign in')!.click();
        });

        expect(onSignIn).toHaveBeenCalledTimes(2);
        expect(container.textContent).not.toContain('Authorization was cancelled');
    });

    it('shows the desktop-only fallback when browser OAuth is unavailable', async () => {
        await draw({}, { onSignIn: vi.fn(), canSignIn: false });

        expect(container.textContent).toContain('Browser sign-in is only available in the Clowdy desktop app');
        expect(buttons()).toHaveLength(0);
    });

    it('keeps a retry attempt active when an earlier cancelled attempt settles later', async () => {
        const first = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const firstCancel = vi.fn();
        const secondCancel = vi.fn();
        const onSignIn = vi
            .fn<() => McpSignInAttempt>()
            .mockImplementationOnce(() => ({ done: first.promise, cancel: firstCancel }))
            .mockImplementationOnce(() => ({ done: second.promise, cancel: secondCancel }));

        await draw({}, { onSignIn, canSignIn: true });
        await act(async () => button('Sign in')!.click());
        await act(async () => button('Cancel')!.click());
        await act(async () => button('Sign in')!.click());

        first.reject(new Error('OAuth sign-in cancelled'));
        await act(async () => {
            await first.promise.catch(() => undefined);
        });

        expect(firstCancel).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Complete sign-in in your browser');
        expect(button('Cancel')).toBeDefined();
        expect(container.textContent).not.toContain('OAuth sign-in cancelled');

        second.resolve();
        await act(async () => {
            await second.promise;
        });
        expect(container.textContent).not.toContain('Complete sign-in in your browser');
    });

    it('cancels an active sign-in attempt on unmount', async () => {
        const pending = Promise.withResolvers<void>();
        const cancel = vi.fn();
        const onSignIn = vi.fn(() => ({ done: pending.promise, cancel }));

        await draw({}, { onSignIn, canSignIn: true });
        await act(async () => button('Sign in')!.click());
        act(() => root.unmount());

        expect(cancel).toHaveBeenCalledTimes(1);
        pending.resolve();
    });

    it('uses the short signed-in label for mcpAuth turn marks', () => {
        const marks = turnMarks([
            {
                id: 'i-1',
                runId: 'r-1',
                seq: 1,
                at: 1000,
                body: {
                    kind: 'user',
                    text: 'Signed in to reforma. The MCP server is now authorized and connected. Continue with the user’s request.',
                    from: { kind: 'mcpAuth', serverName: 'reforma' },
                },
            },
        ]);
        expect(marks).toEqual([{ id: 'i-1', title: 'Signed in to reforma', reply: '' }]);
    });

    it('renders a settled Signed in state with no buttons once authorized', async () => {
        await draw({ state: 'authorized', authorizedAt: 1_700_000_000_000 }, { onSignIn: vi.fn(), canSignIn: true });

        expect(container.textContent).toContain('Sign in to reforma');
        expect(container.textContent).toContain('Signed in');
        expect(buttons()).toHaveLength(0);
        expect(container.firstElementChild?.hasAttribute('data-settled')).toBe(true);
    });
});
