// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { showGitFailure } from '../../changes/GitFailureDialog';
import { CommitAuthorRow } from './CommitAuthorRow';

import type { FixtureGitIdentityScript } from '../../../daemon/fixtureGitIdentity';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let view: Root;
let store: RootStore;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    view = createRoot(container);
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => view.unmount());
    container.remove();
    store.dispose();
});

async function show(author?: FixtureGitIdentityScript) {
    const transport = new FixtureTransport({ author });
    store = new RootStore(transport);
    await store.load();
    await act(async () =>
        view.render(
            <RootStoreProvider value={store}>
                <CommitAuthorRow />
            </RootStoreProvider>
        )
    );
    return transport;
}

const button = (text: string) =>
    [...document.querySelectorAll('button')].find(({ textContent }) => textContent === text);
const press = (name: string) => act(async () => button(name)!.click());
const type = (name: string, value: string) =>
    act(async () => {
        const input = document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });

it.each([
    [undefined, 'Dana Fox <dana@example.com>', 'Edit'],
    ['github', 'Dana Fox <583231+dana@users.noreply.github.com>, from your GitHub account', 'Edit'],
    ['clowdy', 'Dana Fox <dana@example.com>, from your Clowdy account', 'Edit'],
    ['none', 'Not set, so Git may refuse to commit', 'Add'],
] as const)('says who the device commits as (%s)', async (author, line, action) => {
    await show(author);

    expect(container.textContent).toContain(line);
    expect(button(action)?.disabled).toBe(false);
});

it('asks for an update on a device from before authors were shown', async () => {
    await show('old');

    expect(container.textContent).toContain(m.desktop_daemon_update_device_required());
    expect(button('Edit')?.disabled).toBe(true);
});

it('saves the author on the device, and keeps the form open when it is refused', async () => {
    const transport = await show('none');
    await press('Add');
    expect(button('Save')?.disabled).toBe(true);

    await type('Name', 'Max');
    await type('Email', 'nope');
    await press('Save');
    expect(document.body.textContent).toContain('Enter a valid email address');

    await type('Email', ' max@example.com ');
    await press('Save');
    await vi.waitFor(() => expect(container.textContent).toContain('Max <max@example.com>'));
    expect(await transport.getGitIdentity()).toEqual({
        identity: { name: 'Max', email: 'max@example.com' },
        source: 'git',
    });
});

it('offers the form where Git refused to commit without an author', async () => {
    const transport = await show('none');
    const failure = { message: 'Git has no name and email', details: { reason: 'commit_author_missing' } };

    act(() => showGitFailure('Git operation failed', failure, undefined, transport));
    await vi.waitFor(() => expect(button('Add name and email')).toBeDefined());
    await press('Add name and email');
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="Email"]')).not.toBeNull());
});
