// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SignInWindow, type SignInWindowProps } from './SignInWindow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let props: SignInWindowProps;
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    props = { name: 'test-sign-in', title: 'Provider', isOpen: true, onCancel: vi.fn(), onRetry: vi.fn() };
});
afterEach(async () => {
    await act(async () => root.unmount());
    for (const modal of Modal.opened) await modal.close(false);
    container.remove();
});
async function draw(change: Partial<SignInWindowProps>) {
    props = { ...props, ...change };
    await act(async () => root.render(<SignInWindow {...props} />));
    await act(async () => new Promise(resolve => setTimeout(resolve, 50)));
}
const dialog = () => document.querySelector('[role="dialog"]')!;
const done = () =>
    [...dialog().querySelectorAll('button')].find(item => item.textContent === m.desktop_conversation_done());

it('keeps device code copying separate from opening the browser and waits without a Done action', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await draw({ session: { step: 'waiting', code: 'ABCD-1234', url: 'https://example.com/login' } });
    const link = dialog().querySelector('a')!;
    link.addEventListener('click', event => event.preventDefault());
    await act(async () => link.click());
    expect({
        url: link.getAttribute('href'),
        copied: copy.mock.calls,
        done: done(),
        steps: dialog().querySelectorAll('li').length,
    }).toEqual({ url: 'https://example.com/login', copied: [], done: undefined, steps: 3 });
    const button = [...dialog().querySelectorAll('button')].find(item => item.textContent?.includes('ABCD-1234'))!;
    await act(async () => button.click());
    expect(copy).toHaveBeenCalledWith('ABCD-1234');
});

it('shows two steps for a link-only login without an input or Done', async () => {
    await draw({ session: { step: 'waiting', url: 'https://example.com/login' } });
    expect({
        steps: dialog().querySelectorAll('li').length,
        input: dialog().querySelector('input'),
        done: done(),
    }).toEqual({ steps: 2, input: null, done: undefined });
});

it('clears a pasted secret after sending and allows another code after the program rejects it', async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    await draw({
        session: { step: 'waiting', url: 'https://example.com/login', pasteCode: { hint: 'code' } },
        onSubmitCode: submit,
    });
    const type = async (value: string) => {
        await act(async () => {
            const input = dialog().querySelector('input')!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    };
    await type('bad-code');
    await act(async () => done()!.click());
    expect({ sent: submit.mock.calls, value: dialog().querySelector('input')!.value }).toEqual({
        sent: [['bad-code']],
        value: '',
    });
    await draw({
        session: {
            step: 'waiting',
            url: 'https://example.com/login',
            pasteCode: { hint: 'code', sent: true, reply: 'Rejected by provider' },
        },
    });
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    await type('replacement-code');
    await act(async () => done()!.click());
    expect(submit.mock.calls).toEqual([['bad-code'], ['replacement-code']]);
});

it('reads the account only when Done is pressed after a command login', async () => {
    const onDone = vi.fn();
    await draw({ command: 'provider login', onDone });
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => done()!.click());
    expect(onDone).toHaveBeenCalledOnce();
});

it('keeps a failure in the window and retries on request', async () => {
    await draw({ session: { step: 'failed', message: 'Provider refused' } });
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    const retry = [...dialog().querySelectorAll('button')].find(item => item.textContent === m.desktop_try_again())!;
    await act(async () => retry.click());
    expect(props.onRetry).toHaveBeenCalledOnce();
});

it.each([
    ['was cancelled elsewhere', { step: 'cancelled' as const, url: 'https://example.com/login' }],
    ['was lost', undefined],
])('offers to try again when the sign-in %s, instead of waiting for it', async (_, session) => {
    await draw({ session });
    const retry = [...dialog().querySelectorAll('button')].find(item => item.textContent === m.desktop_try_again());
    expect({ retry: !!retry, steps: dialog().querySelectorAll('li').length }).toEqual({ retry: true, steps: 0 });
});

it('cancels the running login when the window is dismissed', async () => {
    await draw({ session: { step: 'starting' } });
    await act(async () => Modal.opened[0]!.cancel());
    expect(props.onCancel).toHaveBeenCalledOnce();
});

it('dims the page when it opens straight over it, and leaves the dimming to the window it opens above', async () => {
    const window = () => Modal.opened.find(modal => modal.name === 'test-sign-in')!;
    await draw({});
    expect(window().isModal).toBe(true);

    await draw({ isOpen: false });
    for (const modal of Modal.opened) await modal.close(false);
    const settings = await act(async () => Modal.create({ name: 'settings', type: 'overlay', shadow: true }));
    await draw({ isOpen: true });
    expect({ backdrop: window().isModal, parent: window().options.fromModal === settings }).toEqual({
        backdrop: false,
        parent: true,
    });
});
