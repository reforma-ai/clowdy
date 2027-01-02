// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutomationChat } from './automationChat';
import { AutomationsContext } from './context';
import { ChangeList } from './NotVerified';
import { StepLog } from './StepLog';

import type { ComponentProps } from 'react';
import type { AutomationsStore } from './AutomationsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;

const text = () => container.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
});

describe('the log of a step', () => {
    it('should be read again when a retry was over between two reads of the run', async () => {
        let output = 'the page is broken';
        const api = { stepLog: async () => ({ content: output }) };
        const store = { api } as unknown as AutomationsStore;
        const value = { store } as unknown as ComponentProps<typeof AutomationsContext>['value'];
        const render = (finishedAt: number) =>
            act(async () =>
                reactRoot.render(
                    <AutomationsContext value={value}>
                        <StepLog machineId="m" runId="r" stepId="s" isWorking={false} finishedAt={finishedAt} />
                    </AutomationsContext>
                )
            );
        await render(1);
        expect(text()).toContain('the page is broken');

        output = 'fine';
        await render(2);

        await act(async () => void (await vi.waitFor(() => expect(text()).toContain('fine'))));
        expect(text()).not.toContain('broken');
    });
});

describe('a message to an agent at work', () => {
    it('should stay in sight until the agent has taken it', async () => {
        const items = [{ seq: 3, body: { kind: 'user', text: 'Be careful' } }];
        const device = vi.fn(async () => ({ ok: true }));
        const store = { api: { device }, ask: async () => {} } as unknown as AutomationsStore;
        const chat = new AutomationChat(store, { machineId: 'm', projectId: undefined, chatId: 'c' });
        chat.stream = { items } as unknown as AutomationChat['stream'];

        await chat.send('Be careful');
        expect(chat.waiting).toEqual(['Be careful']);

        chat.stream = {
            items: [...items, { seq: 4, body: { kind: 'user', text: 'Be careful' } }],
        } as unknown as AutomationChat['stream'];
        expect(chat.waiting).toEqual([]);
    });
});

describe('the list of changes', () => {
    it('should show the words of a description that is new', () => {
        const changes = [
            {
                path: 'description',
                part: 'description',
                kind: 'added',
                fields: [{ field: 'description', to: 'Keeps the packages fresh' }],
            },
        ] as unknown as ComponentProps<typeof ChangeList>['changes'];
        act(() =>
            reactRoot.render(<ChangeList changes={changes} document={{ name: 'Upkeep', triggers: [], flow: [] }} />)
        );

        expect(text()).toContain('Keeps the packages fresh');
    });
});
