import { BROWSER_ERROR } from '@clowdy/protocol';
import { expect, it, vi } from 'vitest';

vi.mock('./browser', () => ({ browserUrl: (url: string) => (url.startsWith('https://') ? url : null) }));

import recorded from '../../scripts/fixtures/browser-observation/recorded.json';
import { BrowserAgent } from './browserAgent';

import type { BrowserActionRequest } from '@clowdy/protocol';
import type { BrowserViews } from './browser';

const request = (action: BrowserActionRequest['action']): BrowserActionRequest => ({
    type: 'action',
    actionId: 'a',
    leaseId: 'l',
    runId: 'r',
    chatId: 'c',
    spaceId: 'p',
    action,
});

it('pauses an in-flight click and releases before detaching at end', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
        finish = resolve;
    });
    const calls: Array<{ type: string; modifiers?: number }> = [];
    let attached = false;
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: (_: string, value: { type: string; modifiers?: number }) => {
                calls.push({ type: value.type, modifiers: value.modifiers });
                return pending;
            },
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        close: vi.fn(),
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const states: string[] = [];
    const agent = new BrowserAgent((_id, phase) => states.push(phase));
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const click = agent.execute(
        request({ type: 'click', target: { x: 10, y: 20 }, modifiers: ['shift', 'control'] }),
        view
    );
    view.onAgentCommand?.('tab', 'pause');
    agent.end('l');
    expect({ calls, attached, states }).toEqual({
        calls: [
            { type: 'mousePressed', modifiers: 10 },
            { type: 'mouseReleased', modifiers: 10 },
        ],
        attached: true,
        states: ['paused'],
    });
    finish();
    await expect(click).rejects.toThrow(BROWSER_ERROR.paused);
    expect(attached).toBe(false);
});

it('closes the page promptly if release fails while the press is still pending', async () => {
    const close = vi.fn();
    let attached = false;
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: (_: string, value: { type: string }) =>
                value.type === 'mousePressed' ? new Promise(() => {}) : Promise.reject(new Error('release failed')),
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        close,
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await expect(agent.execute(request({ type: 'click', target: { x: 10, y: 20 } }), view)).rejects.toThrow(
        'release failed'
    );
    expect(close).toHaveBeenCalledOnce();
    agent.end('l');
    expect(attached).toBe(false);
});

it('keeps a handoff available after the run ends and reattaches to the completed page', async () => {
    let attached = false;
    let url = '';
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async (address: string) => {
            url = address;
        },
        getURL: () => url,
        getTitle: () => 'Example',
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    expect(view.agentState?.('tab')).toEqual({ phase: 'handed_off' });
    const next = { ...request({ type: 'open', url: 'https://other.test' }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow(BROWSER_ERROR.paused);
    view.onAgentCommand?.('tab', 'done');
    expect(view.agentState?.('tab')).toBeUndefined();
    expect(await agent.execute(next, view)).toMatchObject({
        url: 'https://example.test',
        text: 'The user completed the handoff',
    });
    agent.end('next');
});

it.each(['mousePressed', 'mouseReleased'] as const)(
    'recovers when %s never acknowledges after the run ends',
    async stalled => {
        vi.useFakeTimers();
        try {
            let attached = false;
            let closed = false;
            const contents = {
                debugger: {
                    attach: () => {
                        attached = true;
                    },
                    detach: () => {
                        attached = false;
                    },
                    isAttached: () => attached,
                    sendCommand: (_: string, value: { type: string }) =>
                        value.type === stalled ? new Promise(() => {}) : Promise.resolve(),
                },
                on: () => undefined,
                once: () => undefined,
                off: () => undefined,
                isDestroyed: () => closed,
                loadURL: async () => undefined,
                getURL: () => 'https://example.test',
                getTitle: () => 'Example',
                close: () => {
                    closed = true;
                    attached = false;
                },
            };
            const view = {
                agentTab: () => ({ id: 'tab', contents }),
                agentVisible: () => true,
                agentChanged: () => undefined,
            } as unknown as BrowserViews;
            const agent = new BrowserAgent(() => {});
            await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
            const click = agent.execute(request({ type: 'click', target: { x: 10, y: 20 } }), view);
            const rejected = expect(click).rejects.toThrow('timed out');
            view.onAgentCommand?.('tab', 'pause');
            agent.end('l');
            await vi.advanceTimersByTimeAsync(2_001);
            await rejected;
            expect(attached).toBe(false);
            expect(closed).toBe(stalled === 'mouseReleased');
        } finally {
            vi.useRealTimers();
        }
    }
);

it('reads and finds controls through the browser action interface', async () => {
    let index = 0;
    let attached = false;
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string) => {
                const entry = recorded.initialRecording[index++];
                expect(entry.method).toBe(method);
                if (!('result' in entry)) throw new Error('Out of process');
                return entry.result;
            },
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Fixture',
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const observed = await agent.execute(request({ type: 'observe' }), view);
    const found = await agent.execute(request({ type: 'find', role: 'button', name: 'Menu' }), view);
    expect(observed.text).toContain('button (collapsed) "Menu"');
    expect(found.text).toContain('button (collapsed) "Menu"');
    agent.end('l');
    index = 0;
    await agent.execute(request({ type: 'open', url: 'https://example.test', attachSelected: true }), view);
    const reattached = await agent.execute(request({ type: 'observe' }), view);
    expect(reattached.text).toContain('No changes');
    expect(reattached.generation).toBe(observed.generation);
    agent.end('l');
});
