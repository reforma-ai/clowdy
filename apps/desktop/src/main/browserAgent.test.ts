import { EventEmitter } from 'node:events';
import { BROWSER_ERROR } from '@clowdy/protocol';
import { expect, it, vi } from 'vitest';

vi.mock('./browser', () => ({ browserUrl: (url: string) => (url.startsWith('https://') ? url : null) }));
vi.mock('electron', () => ({
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    screen: { getAllDisplays: () => [{ scaleFactor: 2 }] },
}));

import recorded from '../../scripts/fixtures/browser-observation/recorded.json';
import { BrowserAgent } from './browserAgent';

import type { BrowserActionRequest } from '@clowdy/protocol';
import type { WebContents } from 'electron';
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

const dragSourceResponse = (method: string, nativeDrag = false) => {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0 } };
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 1 };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'source' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: nativeDrag } };
    return {};
};

it('does not navigate when dialog interception cannot be enabled', async () => {
    let attached = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.enable') throw new Error('Page domain unavailable');
            return {};
        },
    });
    const loadURL = vi.fn(async () => {});
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL,
        getURL: () => 'about:blank',
        getTitle: () => '',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await expect(agent.execute(request({ type: 'open', url: 'https://example.test' }), view)).rejects.toThrow(
        'Page domain unavailable'
    );
    expect(loadURL).not.toHaveBeenCalled();
    expect(attached).toBe(false);
});

it('reports a malformed dialog event and permits dismissal only', async () => {
    let attached = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.handleJavaScriptDialog') debug.emit('message', {}, 'Page.javascriptDialogClosed', {});
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    debug.emit('message', {}, 'Page.javascriptDialogOpening', undefined);
    await expect(agent.execute(request({ type: 'dialog', action: 'accept' }), view)).rejects.toThrow(
        'only be dismissed'
    );
    const result = await agent.execute(request({ type: 'dialog', action: 'dismiss' }), view);
    expect(result.notices).toContain('Prompt or unknown dialogs are not supported');
    agent.end('l');
});

it('retains log entries that exceed the result text limit', async () => {
    let attached = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async () => ({}),
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    for (let i = 0; i < 150; i++)
        debug.emit('message', {}, 'Runtime.consoleAPICalled', {
            type: 'error',
            args: [{ value: `entry-${i} ${'x'.repeat(990)}` }],
        });
    const first = await agent.execute(request({ type: 'logs', limit: 500 }), view);
    const second = await agent.execute(request({ type: 'logs', limit: 500 }), view);
    expect(first.text).toContain('entry-0 ');
    expect(second.text).toContain('entry-149 ');
    agent.end('l');
});

it('pauses an in-flight click and releases before detaching at end', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
        finish = resolve;
    });
    let started!: () => void;
    const pressed = new Promise<void>(resolve => {
        started = resolve;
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
                if (value.type === 'mouseMoved') return Promise.resolve();
                if (value.type === 'mousePressed') started();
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
    await pressed;
    view.onAgentCommand?.('tab', 'pause');
    agent.end('l');
    expect({ calls, attached, states }).toEqual({
        calls: [
            { type: 'mouseMoved', modifiers: 10 },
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
                value.type === 'mousePressed'
                    ? new Promise(() => {})
                    : value.type === 'mouseReleased'
                      ? Promise.reject(new Error('release failed'))
                      : Promise.resolve(),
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

it.each([
    {
        outcome: 'acknowledges',
        cancel: (pending: Promise<void>) => pending,
        settle: (resolve: () => void, _reject: (error: Error) => void) => resolve(),
        error: BROWSER_ERROR.paused,
        remainsAttached: true,
    },
    {
        outcome: 'rejects',
        cancel: (pending: Promise<void>) => pending,
        settle: (_resolve: () => void, reject: (error: Error) => void) => reject(new Error('cancellation failed')),
        error: 'cancellation failed',
        remainsAttached: false,
    },
    {
        outcome: 'throws',
        cancel: (_pending: Promise<void>) => {
            throw new Error('cancellation failed');
        },
        settle: (resolve: () => void, _reject: (error: Error) => void) => resolve(),
        error: 'cancellation failed',
        remainsAttached: false,
    },
])(
    'releases an interrupted drag when native cancellation $outcome',
    async ({ cancel, settle, error, remainsAttached }) => {
        let moving!: () => void;
        const moveStarted = new Promise<void>(resolve => {
            moving = resolve;
        });
        let releaseObserved!: () => void;
        const released = new Promise<void>(resolve => {
            releaseObserved = resolve;
        });
        let finishCancellation!: () => void;
        const cancellation = new Promise<void>((resolve, reject) => {
            finishCancellation = () => settle(resolve, reject);
        });
        let onMessage: ((_event: unknown, method: string, params: { data: object }) => void) | undefined;
        let onMouse:
            | ((_event: unknown, input: { type: string; movementX: number; movementY: number }) => void)
            | undefined;
        const events: string[] = [];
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
                on: (_event: string, listener: typeof onMessage) => {
                    onMessage = listener;
                },
                off: () => {
                    onMessage = undefined;
                },
                sendCommand: (method: string, value: { type?: string }) => {
                    if (method === 'Input.dispatchDragEvent') {
                        events.push(value.type!);
                        if (value.type === 'dragCancel') return cancel(cancellation);
                    }
                    return Promise.resolve(dragSourceResponse(method));
                },
            },
            on: (event: string, listener: typeof onMouse) => {
                if (event === 'before-mouse-event') onMouse = listener;
            },
            once: () => undefined,
            off: () => undefined,
            sendInputEvent: (input: { type: string; modifiers?: string[] }) => {
                events.push(input.type);
                if (input.type === 'mouseUp') releaseObserved();
                if (input.type === 'mouseMove') {
                    onMouse?.(undefined, { type: 'mouseMove', movementX: 0, movementY: 0 });
                    if (input.modifiers?.includes('leftbuttondown')) {
                        onMessage?.(undefined, 'Input.dragIntercepted', { data: { items: [] } });
                        moving();
                    }
                } else view.onAgentInput?.(contents as unknown as WebContents);
            },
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
        const agent = new BrowserAgent(() => {});
        await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
        const drag = agent.execute(
            request({ type: 'drag', from: { x: 10, y: 20 }, to: { x: 100, y: 20 }, steps: 2 }),
            view
        );
        const rejected = expect(drag).rejects.toThrow(error);
        await moveStarted;
        onMouse?.(undefined, { type: 'mouseMove', movementX: 0, movementY: 0 });
        await released;
        expect(events).toEqual(['mouseMove', 'mouseDown', 'mouseMove', 'dragCancel', 'mouseUp']);
        finishCancellation();
        await rejected;
        expect(attached).toBe(remainsAttached);
        agent.end('l');
    }
);

it('closes the page when a drag release fails', async () => {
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
            on: () => undefined,
            off: () => undefined,
            sendCommand: (method: string) => Promise.resolve(dragSourceResponse(method)),
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        sendInputEvent: (input: { type: string }) => {
            if (input.type === 'mouseUp') throw new Error('release failed');
        },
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
    await expect(
        agent.execute(request({ type: 'drag', from: { x: 10, y: 20 }, to: { x: 100, y: 20 }, steps: 2 }), view)
    ).rejects.toThrow('release failed');
    expect(close).toHaveBeenCalledOnce();
    expect(attached).toBe(false);
});

it('rejects a native drag without interception and releases the pointer', async () => {
    const events: string[] = [];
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
            on: () => undefined,
            off: () => undefined,
            sendCommand: (method: string, value?: { type?: string }) => {
                if (method === 'Input.dispatchDragEvent') events.push(value!.type!);
                return Promise.resolve(dragSourceResponse(method, true));
            },
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        sendInputEvent: (input: { type: string }) => events.push(input.type),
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
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await expect(
        agent.execute(request({ type: 'drag', from: { x: 10, y: 20 }, to: { x: 100, y: 20 }, steps: 2 }), view)
    ).rejects.toThrow('Native drag and drop is not available for this element.');
    expect(events).toEqual(['mouseMove', 'mouseDown', 'mouseMove', 'mouseMove', 'mouseUp']);
    agent.end('l');
});

it.each([
    ['typing', { type: 'type', ref: 1, text: 'hello' }],
    ['a key press', { type: 'key', ref: 1, key: 'Enter' }],
] as const)('does not send %s when the user interrupts focus', async (_name, action) => {
    let finishFocus!: () => void;
    const focus = new Promise<void>(resolve => {
        finishFocus = resolve;
    });
    let focusing!: () => void;
    const focusStarted = new Promise<void>(resolve => {
        focusing = resolve;
    });
    let index = 0;
    let recording = true;
    let backendNodeId = 0;
    const input: string[] = [];
    const objectGroups = new Set<string>();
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
            sendCommand: async (method: string, params: { backendNodeId?: number; objectGroup?: string }) => {
                if (recording) {
                    const entry = recorded.initialRecording[index++];
                    if (!('result' in entry)) throw new Error('Out of process');
                    return entry.result;
                }
                if (method.startsWith('Input.')) input.push(method);
                if (method === 'DOM.resolveNode') {
                    objectGroups.add(params.objectGroup!);
                    backendNodeId = params.backendNodeId!;
                    return { object: { objectId: 'target' } };
                }
                if (method === 'Runtime.releaseObjectGroup') objectGroups.delete(params.objectGroup!);
                if (method === 'Runtime.callFunctionOn')
                    return { result: { value: { connected: true, disabled: false, visible: true } } };
                if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
                if (method === 'Page.getLayoutMetrics')
                    return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
                if (method === 'DOM.getNodeForLocation') return { backendNodeId };
                if (method === 'DOM.focus') {
                    focusing();
                    await focus;
                }
                return {};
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
    await agent.execute(request({ type: 'observe' }), view);
    recording = false;
    const pending = agent.execute(request(action), view);
    const rejected = expect(pending).rejects.toThrow(BROWSER_ERROR.paused);
    await focusStarted;
    view.onAgentInput?.(contents as unknown as WebContents);
    finishFocus();
    await rejected;
    expect(input).toEqual([]);
    expect(objectGroups.size).toBe(0);
    expect(attached).toBe(true);
    agent.end('l');
});

it('ends the lease if the debugger cannot release an action object group', async () => {
    let index = 0;
    let recording = true;
    let backendNodeId = 0;
    let attached = false;
    const states: string[] = [];
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string, params: { backendNodeId?: number }) => {
                if (recording) {
                    const entry = recorded.initialRecording[index++];
                    if (!('result' in entry)) throw new Error('Out of process');
                    return entry.result;
                }
                if (method === 'DOM.resolveNode') {
                    backendNodeId = params.backendNodeId!;
                    return { object: { objectId: 'target' } };
                }
                if (method === 'Runtime.callFunctionOn')
                    return { result: { value: { connected: true, disabled: false, visible: true } } };
                if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
                if (method === 'Page.getLayoutMetrics')
                    return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
                if (method === 'DOM.getNodeForLocation') return { backendNodeId };
                if (method === 'Runtime.releaseObjectGroup') throw new Error('Debugger failed');
                return {};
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
    const agent = new BrowserAgent((_id, state) => states.push(state));
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'observe' }), view);
    recording = false;
    await expect(agent.execute(request({ type: 'type', ref: 1, text: 'hello' }), view)).rejects.toThrow(
        'Browser object cleanup failed'
    );
    expect({ attached, states }).toEqual({ attached: false, states: ['ended'] });
});

it('keeps the lease when navigation destroys a child debugger session during an action', async () => {
    let index = 0;
    let recording = true;
    let attached = false;
    let navigation: ((_event: unknown, url: string, inPlace: boolean, main: boolean) => void) | undefined;
    let finishFocus!: () => void;
    const focus = new Promise<void>(resolve => {
        finishFocus = resolve;
    });
    let focusStarted!: () => void;
    const focusing = new Promise<void>(resolve => {
        focusStarted = resolve;
    });
    let targetBackend = 0;
    const states: string[] = [];
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string, params: { backendNodeId?: number }, session?: string) => {
                if (recording) {
                    const entry = recorded.initialRecording[index++];
                    if (!('result' in entry)) throw new Error('Out of process');
                    return entry.result;
                }
                if (method === 'DOM.resolveNode') {
                    targetBackend = params.backendNodeId!;
                    return { object: { objectId: 'target' } };
                }
                if (method === 'Runtime.callFunctionOn')
                    return { result: { value: { connected: true, disabled: false, visible: true } } };
                if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
                if (method === 'Page.getLayoutMetrics')
                    return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
                if (method === 'DOM.getFrameOwner') return { backendNodeId: 300 };
                if (method === 'DOM.getNodeForLocation') return { backendNodeId: session ? targetBackend : 300 };
                if (method === 'DOM.focus') {
                    focusStarted();
                    await focus;
                }
                if (method === 'Runtime.releaseObjectGroup' && session)
                    throw new Error('Session with given id not found.');
                return {};
            },
        },
        on: (event: string, listener: typeof navigation) => {
            if (event === 'did-start-navigation') navigation = listener;
        },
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
    const agent = new BrowserAgent((_id, state) => states.push(state));
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const observed = await agent.execute(request({ type: 'observe' }), view);
    const frames = [...observed.text!.matchAll(/(\d+) button "Frame action"/g)];
    expect(frames).toHaveLength(2);
    const ref = Number(frames[1][1]);
    recording = false;
    const pending = agent.execute(request({ type: 'type', ref, text: 'hello' }), view);
    const rejected = expect(pending).rejects.toThrow(BROWSER_ERROR.staleRef(ref));
    await focusing;
    navigation?.(undefined, 'https://example.test/next', false, true);
    finishFocus();
    await rejected;
    expect({ attached, states }).toEqual({ attached: true, states: [] });
    agent.end('l');
});

it('keeps a stalled element action guarded until it settles after Stop', async () => {
    vi.useFakeTimers();
    try {
        let index = 0;
        let recording = true;
        let attached = false;
        let resolveNode!: (value: object) => void;
        const node = new Promise<object>(resolve => {
            resolveNode = resolve;
        });
        let resolving!: () => void;
        const started = new Promise<void>(resolve => {
            resolving = resolve;
        });
        const states: string[] = [];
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
                    if (recording) {
                        const entry = recorded.initialRecording[index++];
                        if (!('result' in entry)) throw new Error('Out of process');
                        return entry.result;
                    }
                    if (method === 'DOM.resolveNode') {
                        resolving();
                        return node;
                    }
                    return {};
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
        const agent = new BrowserAgent((_id, state) => states.push(state));
        await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
        await agent.execute(request({ type: 'observe' }), view);
        recording = false;
        const pending = agent.execute(request({ type: 'type', ref: 1, text: 'hello' }), view);
        const rejected = expect(pending).rejects.toThrow(BROWSER_ERROR.paused);
        await started;
        view.onAgentCommand?.('tab', 'pause');
        await vi.advanceTimersByTimeAsync(2_001);
        expect({ attached, states }).toEqual({ attached: true, states: ['paused', 'ended'] });
        const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
        await expect(agent.execute(next, view)).rejects.toThrow('Browser debugger is unavailable');
        resolveNode({ object: { objectId: 'old-target' } });
        await rejected;
        await agent.execute(next, view);
        expect(attached).toBe(true);
        agent.end('next');
    } finally {
        vi.useRealTimers();
    }
});

async function stalledActionFixture(kind: 'open' | 'hover') {
    let finish!: () => void;
    const command = new Promise<void>(resolve => {
        finish = resolve;
    });
    let notifyStarted!: () => void;
    const started = new Promise<void>(resolve => {
        notifyStarted = resolve;
    });
    const tabs: Array<{ id: string; contents: { attached: boolean; closed: boolean } }> = [];
    const create = () => {
        const id = `tab-${tabs.length + 1}`;
        const first = tabs.length === 0;
        const contents = {
            attached: false,
            closed: false,
            debugger: {
                attach: () => {
                    contents.attached = true;
                },
                detach: () => {
                    contents.attached = false;
                },
                isAttached: () => contents.attached,
                sendCommand: async (method: string, input?: { type?: string }) => {
                    if (
                        first &&
                        kind === 'hover' &&
                        method === 'Input.dispatchMouseEvent' &&
                        input?.type === 'mouseMoved'
                    ) {
                        notifyStarted();
                        await command;
                    }
                    return {};
                },
            },
            on: () => undefined,
            once: () => undefined,
            off: () => undefined,
            isDestroyed: () => contents.closed,
            close: () => {
                contents.closed = true;
            },
            loadURL: async () => {
                if (first && kind === 'open') {
                    notifyStarted();
                    await command;
                }
            },
            getURL: () => 'https://example.test',
            getTitle: () => 'Fixture',
        };
        tabs.push({ id, contents });
        return { id, contents };
    };
    const view = {
        agentTab: (_space: string, existing?: string) => tabs.find(tab => tab.id === existing) ?? create(),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const states: string[] = [];
    const agent = new BrowserAgent((_id, state) => states.push(state));
    const opening = agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    if (kind === 'hover') await opening;
    const pending =
        kind === 'open' ? opening : agent.execute(request({ type: 'hover', target: { x: 10, y: 20 } }), view);
    return { agent, view, tabs, states, pending, started, finish };
}

it.each(['open', 'hover'] as const)(
    'keeps the old page open but isolates a new run after a stalled %s is stopped',
    async kind => {
        vi.useFakeTimers();
        try {
            const fixture = await stalledActionFixture(kind);
            const rejected = expect(fixture.pending).rejects.toThrow(BROWSER_ERROR.paused);
            await fixture.started;
            fixture.view.onAgentCommand?.('tab-1', 'pause');
            await vi.advanceTimersByTimeAsync(2_001);
            expect({ states: fixture.states, old: fixture.tabs[0].contents }).toMatchObject({
                states: ['paused', 'ended'],
                old: { attached: true, closed: false },
            });
            const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
            await fixture.agent.execute(next, fixture.view);
            expect(fixture.tabs.map(tab => tab.id)).toEqual(['tab-1', 'tab-2']);
            fixture.finish();
            await rejected;
            expect(fixture.tabs[1].contents.attached).toBe(true);
            fixture.agent.end('next');
        } finally {
            vi.useRealTimers();
        }
    }
);

it('keeps control when user input interrupts a responsive coordinate action', async () => {
    vi.useFakeTimers();
    try {
        const fixture = await stalledActionFixture('hover');
        await fixture.started;
        fixture.view.onAgentInput?.(fixture.tabs[0].contents as unknown as WebContents);
        fixture.finish();
        await fixture.pending;
        await vi.advanceTimersByTimeAsync(2_001);
        expect({ states: fixture.states, tab: fixture.tabs[0].contents }).toMatchObject({
            states: [],
            tab: { attached: true, closed: false },
        });
        fixture.agent.end('l');
    } finally {
        vi.useRealTimers();
    }
});

it('navigates to the requested address after the user completes a handoff', async () => {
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
        url: 'https://other.test',
        text: 'The user completed the handoff',
    });
    agent.end('next');
});

it('captures a bounded full-page image and rejects oversized pages', async () => {
    let attached = false;
    let height = 2000;
    let data = '/9j/2Q==';
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string) =>
                method === 'Page.getLayoutMetrics' ? { cssContentSize: { width: 800, height } } : { data },
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    expect((await agent.execute(request({ type: 'screenshot', fullPage: true }), view)).image).toEqual({
        mimeType: 'image/jpeg',
        data: '/9j/2Q==',
    });
    data = 'anBlZw==';
    await expect(agent.execute(request({ type: 'screenshot', fullPage: true }), view)).rejects.toThrow(
        'The page capture is too large or invalid'
    );
    height = 30_000;
    await expect(agent.execute(request({ type: 'screenshot', fullPage: true }), view)).rejects.toThrow(
        'The page is too large to capture'
    );
    agent.end('l');
});

it.each(['mousePressed', 'mouseReleased'] as const)(
    'recovers when %s never acknowledges after the run ends',
    async stalled => {
        vi.useFakeTimers();
        try {
            let attached = false;
            let closed = false;
            let started!: () => void;
            const pressed = new Promise<void>(resolve => {
                started = resolve;
            });
            const contents = {
                debugger: {
                    attach: () => {
                        attached = true;
                    },
                    detach: () => {
                        attached = false;
                    },
                    isAttached: () => attached,
                    sendCommand: (_: string, value: { type: string }) => {
                        if (value.type === 'mousePressed') started();
                        return value.type === stalled ? new Promise(() => {}) : Promise.resolve();
                    },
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
            await pressed;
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
