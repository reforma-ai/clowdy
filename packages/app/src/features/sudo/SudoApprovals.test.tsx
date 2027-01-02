// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { ROUTES, SUDO_INVALID_PASSWORD_REASON } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type FixtureSudoScript, fixtureSudoRequests } from '../../daemon/fixtureSudo';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { interactiveLane } from '../../daemon/interactiveRoutes';
import { TestHttpTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider } from '../../stores';
import { SudoApprovals } from './SudoApprovals';
import { SudoApprovalsStore } from './SudoApprovalsStore';

import type { SudoApprovalRequest } from '@clowdy/protocol';

const memoryStorage = () => {
    const values = new Map<string, string>();
    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
    };
};

let dom: Root;
let store: RootStore | undefined;
beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dom = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
    act(() => dom.unmount());
    store?.dispose();
    store = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

const pass = (ms: number) =>
    act(async () => {
        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
        else await new Promise(resolve => setTimeout(resolve, ms));
    });
const dialog = () => document.querySelector('[role=alertdialog]');
const button = (name: string) =>
    [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === name)!;
const press = (element: HTMLElement) => act(async () => element.click());
const passwordInput = () => dialog()!.querySelector<HTMLInputElement>('input[type=password]')!;
const type = (value: string) =>
    act(async () => {
        const input = passwordInput();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
const key = (element: Element, name: string) =>
    act(async () => void element.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));

/** The app's store over a fixture daemon that has the script's questions, and the dialog, open. */
async function open(script: FixtureSudoScript) {
    const transport = new FixtureTransport({ sudo: fixtureSudoRequests(script) });
    const answer = vi.spyOn(transport, 'answerSudoRequest');
    store = new RootStore(transport, { storage: memoryStorage() });
    vi.spyOn(store, 'daemonLabel').mockReturnValue('Build box');
    await act(async () => store!.load());
    await act(async () =>
        dom.render(
            <RootStoreProvider value={store!}>
                <SudoApprovals />
            </RootStoreProvider>
        )
    );
    await pass(100);
    await act(() => vi.waitFor(() => expect(dialog()).toBeTruthy()));
    return { transport, answer };
}

it('shows what asks for sudo and where, and takes Allow only after a moment and with a password', async () => {
    const { answer } = await open('chat');
    const { textContent } = dialog()!;
    for (const text of [
        'Run as administrator?',
        'Build box asks to run a command with sudo',
        'Set up the local database',
        'apt-get install -y postgresql-16 libpq-dev',
        '/home/max/projects/car-rental',
        'Only this time',
    ])
        expect(textContent).toContain(text);
    expect(document.activeElement).toBe(passwordInput());

    await type('secret');
    expect(button('Allow').disabled).toBe(true);
    await key(passwordInput(), 'Enter');
    await pass(50);
    expect(answer).not.toHaveBeenCalled();

    await pass(700);
    expect(button('Allow').disabled).toBe(false);
    await type('');
    expect(button('Allow').disabled).toBe(true);
    await key(passwordInput(), 'Enter');
    await pass(50);
    expect(dialog()!.textContent).toContain('Enter your password');
    expect(answer).not.toHaveBeenCalled();
});

it('names an installer, and the account of a command that is not for root', async () => {
    const { transport } = await open('install');
    expect(dialog()!.textContent).toContain('Installer');
    await act(async () => transport.setSudoRequests(fixtureSudoRequests('user')));
    await act(() => vi.waitFor(() => expect(dialog()?.textContent).toContain('Run as postgres?')));
    expect(dialog()!.textContent).toContain('max → postgres');
});

it('allows once with Enter', async () => {
    const { answer } = await open('chat');
    await pass(700);
    await type('secret');
    await key(passwordInput(), 'Enter');
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', { allow: true, password: 'secret', remember: 'once' });
    expect(dialog()).toBeNull();
});

it('allows for the session when that is chosen', async () => {
    const { answer } = await open('chat');
    await pass(700);
    await type('secret');
    const select = dialog()!.querySelector<HTMLElement>('button[aria-haspopup=listbox]')!;
    await press(select);
    await pass(100);
    const option = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(
        element => element.textContent?.trim() === 'For this session'
    )!;
    await press(option);
    await pass(300);
    await press(button('Allow'));
    await pass(100);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', {
        allow: true,
        password: 'secret',
        remember: 'session',
    });
});

it('keeps the question after a wrong password, and takes the right one next', async () => {
    const { answer } = await open('chat');
    await pass(700);
    await type('wrong');
    await press(button('Allow'));
    await pass(100);
    expect(dialog()!.textContent).toContain('Incorrect password');
    expect(passwordInput().value).toBe('');
    expect(document.activeElement).toBe(passwordInput());
    expect(button('Allow').disabled).toBe(true);

    await type('secret');
    expect(dialog()!.textContent).not.toContain('Incorrect password');
    await press(button('Allow'));
    await pass(1000);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
});

it('does not call a lost connection a wrong password', async () => {
    const { answer } = await open('chat');
    answer.mockRejectedValueOnce(new TransportError('The daemon cannot be reached'));
    await pass(700);
    await type('secret');
    await press(button('Allow'));
    await pass(100);
    expect(dialog()!.textContent).not.toContain('Incorrect password');
    expect(passwordInput().value).toBe('');
});

it.each([
    [403, 'This account is not allowed to run sudo'],
    [409, 'This sudo request has expired'],
])('says why the device refused with %i, and closes when the question is over there', async (status, reason) => {
    const { transport, answer } = await open('chat');
    const error = vi.spyOn(toast, 'error');
    answer.mockRejectedValueOnce(new TransportError(reason, status));
    // No event announces it: the refusal alone makes the app read the list again.
    vi.spyOn(transport, 'sudoRequests').mockResolvedValue([]);
    await pass(700);
    await type('secret');
    await press(button('Allow'));
    await pass(1000);
    expect(error).toHaveBeenCalledExactlyOnceWith({ message: reason });
    expect(dialog()).toBeNull();
});

it('denies one question and asks the next with an empty password', async () => {
    const { answer } = await open('many');
    expect(dialog()!.textContent).toContain('More requests waiting: 1');
    await type('half-typed');
    await press(button('Deny'));
    await act(() => vi.waitFor(() => expect(dialog()?.textContent).toContain('apt-get install -y chromium')));
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', { allow: false });
    expect(passwordInput().value).toBe('');
});

it('denies once with Escape, without coming back while the answer travels', async () => {
    // The dialog listens for keys from an animation frame on, which the fake clock outruns.
    vi.useRealTimers();
    const { answer } = await open('chat');
    const { promise, resolve } = Promise.withResolvers<void>();
    answer.mockReturnValueOnce(promise);
    await key(passwordInput(), 'Escape');
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', { allow: false });
    expect(dialog()).toBeNull();
    await act(async () => resolve());
    await pass(1000);
    expect(answer).toHaveBeenCalledOnce();
    expect(dialog()).toBeNull();
});

it('comes back when the device did not take the Escape, and ignores Escape while it answers', async () => {
    vi.useRealTimers();
    const { answer } = await open('chat');
    answer.mockRejectedValueOnce(new TransportError('The daemon cannot be reached'));
    await key(passwordInput(), 'Escape');
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', { allow: false });
    expect(dialog()).toBeTruthy();
    answer.mockClear();
    answer.mockReturnValueOnce(new Promise(() => undefined));
    await type('secret');
    await press(button('Allow'));
    await key(passwordInput(), 'Escape');
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('sudo-chat', expect.objectContaining({ allow: true }));
    expect(dialog()).toBeTruthy();
});

it('counts the last seconds down', async () => {
    await open('expiring');
    expect(dialog()!.textContent).toMatch(/Denied in 1\d s without an answer/);
});

const request = (id: string, createdAt: number): SudoApprovalRequest => ({
    ...fixtureSudoRequests('chat')[0]!,
    id,
    createdAt,
});

it('orders the questions of several devices by age, and drops those of a device that left', async () => {
    const approvals = new SudoApprovalsStore();
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);
    approvals.setSessionRequests('one', 'Laptop', [request('a', 3), request('b', 1)], first);
    // The devices may give the same ID.
    approvals.setSessionRequests('two', 'Server', [request('a', 2)], second);
    const shown = () => approvals.requests.map(({ deviceName, request: { id } }) => `${deviceName} ${id}`);
    expect(shown()).toEqual(['Laptop b', 'Server a', 'Laptop a']);

    await approvals.answer('two', 'a', { allow: false });
    expect(second).toHaveBeenCalledExactlyOnceWith('a', { allow: false });
    expect(first).not.toHaveBeenCalled();
    expect(shown()).toEqual(['Laptop b', 'Laptop a']);
    // A list read before the answer arrived does not ask again.
    approvals.setSessionRequests('two', 'Server', [request('a', 2)], second);
    expect(shown()).toEqual(['Laptop b', 'Laptop a']);

    approvals.dropSession('one');
    expect(shown()).toEqual([]);
});

it('follows the questions of a device, and forgets them with the store', async () => {
    const transport = new FixtureTransport();
    store = new RootStore(transport, { storage: memoryStorage() });
    await store.load();
    await vi.advanceTimersByTimeAsync(10);
    expect(store.sudoApprovals.requests).toEqual([]);
    transport.setSudoRequests(fixtureSudoRequests('many'));
    await vi.waitFor(() => expect(store!.sudoApprovals.requests).toHaveLength(2));
    store.dispose();
    expect(store.sudoApprovals.requests).toEqual([]);
});

const answering = (status: number, body: unknown) =>
    new TestHttpTransport({
        url: 'http://127.0.0.1:4310',
        token: 't',
        fetch: (async () => Response.json(body, { status })) as typeof fetch,
    });

it.each([
    [404, { error: { code: 'not_found', message: 'Not found' } }],
    [400, { error: { code: 'invalid', message: 'This daemon request is not supported' } }],
])('has no questions from an older device, which answers %i', async (status, body) => {
    await expect(answering(status, body).sudoRequests()).resolves.toEqual([]);
});

it('tells other failures of the read, and why an answer was refused', async () => {
    await expect(answering(500, {}).sudoRequests()).rejects.toMatchObject({ status: 500 });
    const details = { reason: SUDO_INVALID_PASSWORD_REASON };
    const refusing = answering(403, { error: { code: 'forbidden', message: 'Wrong', details } });
    await expect(
        refusing.answerSudoRequest('a', { allow: true, password: 'x', remember: 'once' })
    ).rejects.toMatchObject({ status: 403, details });
});

// The daemon does not admit these on its socket, and a refusal there would read as an older device with no questions.
it('asks over HTTP, which the daemon serves', () => {
    expect(interactiveLane('GET', ROUTES.sudoRequests)).toBeUndefined();
    expect(interactiveLane('POST', ROUTES.sudoAnswer('sud_1'))).toBeUndefined();
});
