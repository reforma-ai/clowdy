import { EventEmitter } from 'node:events';
import { BROWSER_ERROR, MAX_BROWSER_IMAGE_CHARS } from '@clowdy/protocol';
import { expect, it, vi } from 'vitest';

vi.mock('./browserAddressPolicy', () => ({ browserUrl: (url: string) => (url.startsWith('https://') ? url : null) }));
// Input tests isolate cursor behavior; browserCursor.test.ts covers the real cursor.
vi.mock('./browserCursor', () => ({
    BrowserCursor: class {
        async start() {}
        async navigation() {}
        async move() {}
        async track() {}
        async click() {}
        async setPaused() {}
        async setVisible() {}
        async dispose() {}
    },
}));
vi.mock('electron', () => ({
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    screen: { getAllDisplays: () => [{ scaleFactor: 2 }] },
    clipboard: { writeText: vi.fn(async () => {}), write: vi.fn(async () => {}) },
    ClipboardItem: class {
        constructor(public data: unknown) {}
    },
}));

import { clipboard } from 'electron';

import recorded from '../../../scripts/fixtures/browser-observation/recorded.json';
import { BrowserAgent } from './browserAgent';
import { TabEmulation } from './browserEmulation';
import { SELECT_TEXT_FUNCTION } from './browserSelectText';
import { TabDebugger } from './tabDebugger';

import type { BrowserActionRequest } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';

const mockDebuggers = new WeakMap<object, TabDebugger>();
function tabDebuggerFor(contents: unknown): TabDebugger {
    let session = mockDebuggers.get(contents as object);
    if (!session) {
        session = new TabDebugger(contents as WebContents);
        mockDebuggers.set(contents as object, session);
    }
    return session;
}

const request = <A extends BrowserActionRequest['action']>(action: A): BrowserActionRequest & { action: A } => ({
    type: 'action',
    actionId: 'a',
    leaseId: 'l',
    runId: 'r',
    chatId: 'c',
    spaceId: 'p',
    action,
});

/** Fail promptly if an action ends before the event needed by a test. */
async function waitForActionEvent(event: Promise<void>, action: Promise<unknown>): Promise<void> {
    await Promise.race([
        event,
        action.then(() => {
            throw new Error('Browser action finished before the expected event');
        }),
    ]);
}

it('fails an action event barrier when the action rejects early', async () => {
    const failure = new Error('Action refused');
    await expect(waitForActionEvent(new Promise(() => {}), Promise.reject(failure))).rejects.toBe(failure);
});

it('rejects an action event barrier when the action completes before the event', async () => {
    await expect(waitForActionEvent(new Promise(() => {}), Promise.resolve())).rejects.toThrow(
        'Browser action finished before the expected event'
    );
});

it('leaves an action available for its outcome assertion after the event', async () => {
    const action = Promise.withResolvers<void>();
    await waitForActionEvent(Promise.resolve(), action.promise);
    action.reject(new Error('Action interrupted'));
    await expect(action.promise).rejects.toThrow('Action interrupted');
});

it('pastes into the controlled tab and records markers without handing off', async () => {
    let attached = false;
    const paste = vi.fn();
    const contents = Object.assign(new EventEmitter(), {
        debugger: Object.assign(new EventEmitter(), {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async () => ({}),
        }),
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Fixture',
        paste,
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentTabIsBlank: () => true,
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const state = vi.fn();
    const agent = new BrowserAgent(state);
    await agent.execute(request({ type: 'open', url: 'https://example.test', newTab: true }), view);
    await agent.execute(request({ type: 'paste', ref: null, text: 'hello', format: 'text' }), view);
    expect(clipboard.writeText).toHaveBeenCalledWith('hello');
    expect(paste).toHaveBeenCalledOnce();
    await agent.execute(request({ type: 'paste', ref: null, text: '<b>hello</b>', format: 'html' }), view);
    expect(clipboard.write).toHaveBeenCalledOnce();
    expect(paste).toHaveBeenCalledTimes(2);
    await agent.execute(request({ type: 'markTab', marker: 'deliverable' }), view);
    expect(agent.tabMarker('c', 'p', 'tab', view)).toBe('deliverable');
    await agent.execute(request({ type: 'markTab', marker: 'handoff' }), view);
    expect(agent.tabMarker('c', 'p', 'tab', view)).toBe('handoff');
    expect(agent.tabMarker('other-chat', 'p', 'tab', view)).toBeUndefined();
    agent.markBlankTab('c', 'p', 'tab', view, 'deliverable');
    expect(agent.tabMarker('c', 'p', 'tab', view)).toBe('deliverable');
    expect(() => agent.markBlankTab('other-chat', 'p', 'tab', view, 'handoff')).toThrow('unavailable');
    expect(state).not.toHaveBeenCalledWith('l', 'handed_off');
    agent.end('l');
    expect(agent.tabMarker('c', 'p', 'tab', view)).toBe('deliverable');
    await agent.execute(request({ type: 'open', url: 'https://example.test', resume: true }), view);
    expect(agent.tabMarker('c', 'p', 'tab', view)).toBe('deliverable');
    agent.end('l');
    expect(paste).toHaveBeenCalledTimes(2);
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
        tabDebugger: () => tabDebuggerFor(contents),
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

it('probes only an incomplete origin context and rotates its token on navigation', async () => {
    let attached = false;
    let current = 'https://example.test/private?secret=1';
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string, params?: { worldName?: string }) => {
            if (method === 'Page.getFrameTree')
                return {
                    frameTree: {
                        frame: { id: 'root', url: current, securityOrigin: new URL(current).origin, loaderId: current },
                    },
                };
            if (method === 'Page.createIsolatedWorld') {
                debug.emit('message', undefined, 'Runtime.executionContextCreated', {
                    context: {
                        id: 1,
                        uniqueId: 'unique-world',
                        name: params?.worldName,
                        auxData: { frameId: 'root' },
                    },
                });
                return { executionContextId: 1 };
            }
            if (method === 'Runtime.evaluate') return { result: { value: new URL(current).origin } };
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => current,
        getTitle: () => 'private title',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const first = await agent.execute(request({ type: 'context' }), view);
    expect(first).toMatchObject({ complete: false, top: { kind: 'site', origin: 'https://example.test' }, frames: [] });
    expect(JSON.stringify(first)).not.toContain('private');
    current = 'https://other.test/private';
    contents.emit('did-start-navigation');
    const second = await agent.execute(request({ type: 'context' }), view);
    expect(second).toMatchObject({ complete: false, top: { kind: 'site', origin: 'https://other.test' } });
    expect((second as { generation: string }).generation).not.toBe((first as { generation: string }).generation);
    agent.end('l');
});

it('tracks and clears titles only on the matching live lease across pause and resume', async () => {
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(
        { ...request({ type: 'open', url: 'https://example.test' }), callTitle: 'Inspect the form' },
        view
    );
    expect(view.agentState?.('tab')).toEqual({ phase: 'active', callTitle: 'Inspect the form' });
    agent.setCallTitle('other', 'Wrong title');
    await expect(
        agent.execute({ ...request({ type: 'logs' }), chatId: 'other', callTitle: 'Wrong title' }, view)
    ).rejects.toThrow('Browser lease is unavailable');
    expect(view.agentState?.('tab')).toEqual({ phase: 'active', callTitle: 'Inspect the form' });
    view.onAgentCommand?.('tab', 'pause');
    expect(view.agentState?.('tab')).toEqual({ phase: 'paused', callTitle: 'Inspect the form' });
    view.onAgentCommand?.('tab', 'resume');
    await agent.execute({ ...request({ type: 'logs' }), callTitle: 'Check another site' }, view);
    expect(view.agentState?.('tab')).toEqual({ phase: 'active', callTitle: 'Check another site' });
    agent.setCallTitle('l');
    expect(view.agentState?.('tab')).toEqual({ phase: 'active' });
    agent.end('l');
    agent.setCallTitle('l', 'Stale title');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toBeUndefined());
});

it('probes a selected local file without returning its path', async () => {
    let attached = false;
    let url = 'file:///Users/me/private.html';
    let refreshFailed = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.getFrameTree') {
                if (refreshFailed) throw new Error('frame tree unavailable');
                return { frameTree: { frame: { id: 'root', url, loaderId: 'selected-document' } } };
            }
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        mainFrame: { processId: 1, frameToken: 'selected-frame', detached: false },
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => 'private',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    const context = await agent.execute(request({ type: 'context' }), view);
    expect(context).toMatchObject({ complete: false, top: { kind: 'local-file' }, frames: [] });
    expect(JSON.stringify(context)).not.toContain('private');
    refreshFailed = true;
    const failed = await agent.execute(request({ type: 'context' }), view);
    expect(failed).toMatchObject({ complete: false, top: { kind: 'opaque' }, frames: [] });
    refreshFailed = false;
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'local-file' } });
    url = 'file:///Users/me/other.html';
    const after = await agent.execute(request({ type: 'context' }), view);
    expect(after).toMatchObject({ complete: false, top: { kind: 'opaque' }, frames: [] });
    url = 'file:///Users/me/private.html';
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'opaque' } });
    agent.end('l');
});

it('revokes a selected file after a same-url document replacement without a navigation event', async () => {
    let attached = false;
    let loaderId = 'first';
    const url = 'file:///Users/me/private.html';
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) =>
            method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'root', url, loaderId } } } : {},
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        mainFrame: { processId: 1, frameToken: 'selected-frame', detached: false },
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => '',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'local-file' } });
    debug.emit('message', undefined, 'Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'local-file' } });
    loaderId = 'second';
    const after = await agent.execute(request({ type: 'context' }), view);
    expect(after).toMatchObject({ top: { kind: 'opaque' }, complete: false });
    expect(JSON.stringify(after)).not.toContain('private');
    agent.end('l');
});

it('revokes a selected file when its frame changes before its first probe', async () => {
    let attached = false;
    const url = 'file:///Users/me/private.html';
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) =>
            method === 'Page.getFrameTree'
                ? { frameTree: { frame: { id: 'root', url, loaderId: 'replacement' } } }
                : {},
    });
    const frame = { processId: 1, frameToken: 'original', detached: false };
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        mainFrame: frame,
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => '',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    frame.frameToken = 'replacement';
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({
        top: { kind: 'opaque' },
        complete: false,
    });
    frame.frameToken = 'original';
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'opaque' } });
    agent.end('l');
});

it.each([
    'missing on attachment',
    'detached before probe',
    'detached during probe',
    'process during probe',
    'token during probe',
] as const)('keeps selected metadata opaque when the frame is %s', async scenario => {
    let attached = false;
    let treeQueries = 0;
    let releaseTree: (() => void) | undefined;
    const url = 'file:///Users/me/private.html';
    const frame = { processId: 1, frameToken: 'frame-one', detached: false };
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.getFrameTree') {
                treeQueries++;
                if (treeQueries === 2 && scenario.includes('during probe'))
                    await new Promise<void>(resolve => {
                        releaseTree = resolve;
                    });
                return { frameTree: { frame: { id: 'root', url, loaderId: 'loader' } } };
            }
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        mainFrame: scenario === 'missing on attachment' ? undefined : frame,
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => '',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    contents.mainFrame = frame;
    if (scenario === 'detached before probe') frame.detached = true;
    const pending = agent.execute(request({ type: 'context' }), view);
    void pending.catch(() => {});
    if (scenario.includes('during probe')) {
        try {
            await vi.waitFor(() => expect(releaseTree).toBeDefined());
            if (scenario === 'process during probe') frame.processId = 2;
            else if (scenario === 'detached during probe') frame.detached = true;
            else frame.frameToken = 'frame-two';
        } finally {
            releaseTree?.();
        }
    }
    const result = await pending;
    expect(result).toMatchObject({ top: { kind: 'opaque' }, complete: false });
    expect(JSON.stringify(result)).not.toMatch(/private|frame-one|frame-two/);
    frame.detached = false;
    frame.processId = 1;
    frame.frameToken = 'frame-one';
    expect(await agent.execute(request({ type: 'context' }), view)).toMatchObject({ top: { kind: 'opaque' } });
    agent.end('l');
});

it('keeps a tab isolated when frame inventory cleanup is uncertain', async () => {
    let attached = false;
    let destroyed = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string, params?: { autoAttach?: boolean }) => {
            if (method === 'Target.setAutoAttach' && params?.autoAttach === false)
                throw new Error('cleanup unavailable');
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => destroyed,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        close: () => {
            destroyed = true;
            attached = false;
            contents.emit('destroyed');
        },
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'context' }), view);
    agent.end('l');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' }));
    debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Continue?' });
    expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' });
    view.onAgentCommand?.('tab', 'retry');
    const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow('Browser debugger is unavailable');
    expect(attached).toBe(true);
    view.onAgentCommand?.('tab', 'close');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toBeUndefined());
});

it('keeps a dialog isolated when pending resource cleanup becomes uncertain', async () => {
    let attached = false;
    let dismissals = 0;
    const cleanup = Promise.withResolvers<void>();
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string, params?: { autoAttach?: boolean }) => {
            if (method === 'Target.setAutoAttach' && params?.autoAttach === false) {
                await cleanup.promise;
                throw new Error('cleanup failed');
            }
            if (method === 'Page.handleJavaScriptDialog') {
                dismissals++;
                throw new Error('dismissal failed');
            }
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'context' }), view);
    agent.end('l');
    expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'waiting' });
    debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Continue?' });
    await vi.waitFor(() =>
        expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'dialog', retryAvailable: true })
    );
    cleanup.resolve();
    await vi.waitFor(() => expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' }));
    const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow('Browser debugger is unavailable');
    expect(attached).toBe(true);
    view.onAgentCommand?.('tab', 'retry');
    view.onAgentCommand?.('tab', 'retry');
    expect(dismissals).toBe(1);
    expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' });
});

it('dispatches a hover on a controlled page', async () => {
    let attached = false;
    const inputs: string[] = [];
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method.startsWith('Input.')) inputs.push(method);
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'hover', target: { x: 5, y: 5 } }), view);
    expect(inputs).toContain('Input.dispatchMouseEvent');
    agent.end('l');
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
        tabDebugger: () => tabDebuggerFor(contents),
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
    if (!('url' in result)) throw new Error('Expected a browser action result');
    expect(result.notices).toContain('Prompt or unknown dialogs are not supported');
    agent.end('l');
});

it('keeps an unresolved dialog isolated until dismissal is retried successfully', async () => {
    let attached = false;
    let dismissalFails = true;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.handleJavaScriptDialog') {
                if (dismissalFails) throw new Error('dismissal failed');
                debug.emit('message', {}, 'Page.javascriptDialogClosed', {});
            }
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Continue?' });
    agent.end('l');
    await vi.waitFor(() =>
        expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'dialog', retryAvailable: true })
    );
    const next = { ...request({ type: 'open', url: 'https://example.test', attachSelected: true }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow('Browser debugger is unavailable');
    await vi.waitFor(() => expect(dismissalFails && attached).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 0));
    dismissalFails = false;
    view.onAgentCommand?.('tab', 'retry');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toBeUndefined());
    expect(attached).toBe(false);
    await agent.execute(next, view);
    agent.end('next');
});

it('preserves the handed-off tab after frame inventory cleanup', async () => {
    let attached = false;
    let url = 'about:blank';
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) =>
            method === 'Page.getFrameTree'
                ? {
                      frameTree: {
                          frame: { id: 'root', url: 'https://example.test', securityOrigin: 'https://example.test' },
                      },
                  }
                : {},
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: vi.fn(async (address: string) => {
            url = address;
        }),
        getURL: () => url,
        getTitle: () => 'Example',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'context' }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toEqual({ phase: 'handed_off' }));
    const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow(BROWSER_ERROR.paused);
    view.onAgentCommand?.('tab', 'done');
    expect(await agent.execute(next, view)).toMatchObject({ text: 'The user completed the handoff' });
    expect(contents.loadURL).toHaveBeenCalledTimes(1);
    agent.end('next');
});

it('resumes a previous chat page without navigating it again', async () => {
    let attached = false;
    let url = 'about:blank';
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
        loadURL: vi.fn(async (address: string) => {
            url = address;
        }),
        getURL: () => url,
        getTitle: () => 'Example',
    });
    const view = {
        agentTab: vi.fn(() => ({ id: 'tab', contents })),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    agent.end('l');
    await vi.waitFor(() => expect(attached).toBe(false));
    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test', tabId: 'tab' }),
                leaseId: 'other',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow('belongs to another chat');
    expect(contents.loadURL).toHaveBeenCalledTimes(1);
    await agent.execute(
        { ...request({ type: 'open', url: 'https://example.com/', resume: true }), leaseId: 'next' },
        view
    );
    expect(contents.loadURL).toHaveBeenCalledTimes(1);
    expect(view.agentTab).toHaveBeenLastCalledWith('p', 'tab', undefined, true, true);
    agent.end('next');
});

it('keeps separate owned tab identities across switching without navigating or closing other pages', async () => {
    const tabs = new Map<string, any>();
    const create = (id: string) => {
        let attached = false;
        let url = 'about:blank';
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
        return Object.assign(new EventEmitter(), {
            debugger: debug,
            isDestroyed: () => false,
            getURL: () => url,
            getTitle: () => id,
            loadURL: vi.fn(async (value: string) => {
                url = value;
            }),
        });
    };
    const view = {
        agentTab: (_space: string, existing?: string) => {
            const id = existing ?? `tab-${tabs.size + 1}`;
            if (!tabs.has(id)) tabs.set(id, create(id));
            return { id, contents: tabs.get(id) };
        },
        tabDebugger: (id: string) => {
            const found = tabs.get(id);
            return found ? tabDebuggerFor(found) : undefined;
        },
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    const first = await agent.execute(request({ type: 'open', url: 'https://example.test/a', newTab: true }), view);
    expect(first.tabId).toBe('tab-1');
    agent.end('l');
    const second = await agent.execute(
        { ...request({ type: 'open', url: 'https://example.test/b', newTab: true }), leaseId: 'second' },
        view
    );
    expect(second.tabId).toBe('tab-2');
    agent.end('second');
    const back = await agent.execute(
        { ...request({ type: 'open', url: 'https://example.test/a', tabId: 'tab-1' }), leaseId: 'back' },
        view
    );
    expect(back.tabId).toBe('tab-1');
    expect(tabs.get('tab-1').loadURL).toHaveBeenCalledTimes(1);
    expect(tabs.get('tab-2').loadURL).toHaveBeenCalledTimes(1);
    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test/b', tabId: 'tab-2' }),
                leaseId: 'other',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow('belongs to another chat');
    agent.end('back');
});

it('navigates a selected blank tab only while its owned document is still blank', async () => {
    let attached = false;
    let url = 'about:blank';
    const contents = Object.assign(new EventEmitter(), {
        debugger: Object.assign(new EventEmitter(), {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async () => ({}),
        }),
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => '',
        loadURL: vi.fn(async (value: string) => {
            url = value;
        }),
    });
    const view = {
        agentTab: () => ({ id: 'blank-tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentTabIsBlank: () => url === 'about:blank',
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    const created = await agent.execute(
        request({ type: 'open', url: 'https://example.com/', newTab: true, blank: true }),
        view
    );
    expect(created.url).toBe('about:blank');
    expect(agent.ownsBlankTab('c', 'p', 'blank-tab', view)).toBe(true);
    expect(agent.ownsBlankTab('other', 'p', 'blank-tab', view)).toBe(false);
    expect(agent.ownsBlankTab('c', 'other-space', 'blank-tab', view)).toBe(false);
    expect(contents.loadURL).not.toHaveBeenCalled();
    agent.end('l');
    url = 'https://unapproved.test';
    expect(agent.ownsBlankTab('c', 'p', 'blank-tab', view)).toBe(false);
    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test/', tabId: 'blank-tab', navigateSelected: true }),
                leaseId: 'changed',
            },
            view
        )
    ).rejects.toThrow('owned blank tab is unavailable');
    expect(contents.loadURL).not.toHaveBeenCalled();
    url = 'about:blank';
    const navigated = await agent.execute(
        {
            ...request({ type: 'open', url: 'https://example.test/', tabId: 'blank-tab', navigateSelected: true }),
            leaseId: 'navigate',
        },
        view
    );
    expect(navigated.url).toBe('https://example.test/');
    expect(contents.loadURL).toHaveBeenCalledOnce();
    agent.end('navigate');
});

it('closes only a chat-created tab and isolates a cancelled close until refusal or destruction', async () => {
    let attached = false;
    let url = 'about:blank';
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
        getURL: () => url,
        getTitle: () => '',
        loadURL: async (value: string) => {
            url = value;
        },
    });
    let closeOutcome = Promise.withResolvers<boolean>();
    let closeStarted = Promise.withResolvers<void>();
    const close = vi.fn(() => {
        closeStarted.resolve();
        return closeOutcome.promise;
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
        closeAgentTab: close,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test', newTab: true }), view);
    agent.end('l');
    await expect(agent.closeCreatedTab('other', 'p', 'tab', view, new AbortController().signal)).rejects.toThrow(
        'created by this chat'
    );
    await expect(agent.closeCreatedTab('c', 'other-space', 'tab', view, new AbortController().signal)).rejects.toThrow(
        'created by this chat'
    );
    const abortedBefore = new AbortController();
    abortedBefore.abort();
    await expect(agent.closeCreatedTab('c', 'p', 'tab', view, abortedBefore.signal)).rejects.toThrow('cancelled');
    expect(close).not.toHaveBeenCalled();
    const controller = new AbortController();
    const closing = agent.closeCreatedTab('c', 'p', 'tab', view, controller.signal);
    await closeStarted.promise;
    controller.abort();
    await expect(closing).rejects.toThrow('outcome is pending');
    await expect(
        agent.execute(
            { ...request({ type: 'open', url: 'https://example.test', tabId: 'tab' }), leaseId: 'pending' },
            view
        )
    ).rejects.toThrow('close is still pending');
    closeOutcome.resolve(false);
    await Promise.resolve();
    await agent.execute(
        { ...request({ type: 'open', url: 'https://example.test', tabId: 'tab' }), leaseId: 'again' },
        view
    );
    agent.end('again');
    closeOutcome = Promise.withResolvers<boolean>();
    closeStarted = Promise.withResolvers<void>();
    const completed = agent.closeCreatedTab('c', 'p', 'tab', view, new AbortController().signal);
    await closeStarted.promise;
    contents.emit('destroyed');
    closeOutcome.resolve(true);
    await expect(completed).resolves.toBeUndefined();
    await expect(agent.closeCreatedTab('c', 'p', 'tab', view, new AbortController().signal)).rejects.toThrow(
        'created by this chat'
    );
});

it('refuses to close a pre-existing user page', async () => {
    let attached = false;
    const contents = Object.assign(new EventEmitter(), {
        debugger: Object.assign(new EventEmitter(), {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async () => ({}),
        }),
        isDestroyed: () => false,
        getURL: () => 'https://example.test',
        getTitle: () => '',
        loadURL: async () => {},
    });
    const close = vi.fn();
    const view = {
        agentTab: () => ({ id: 'user-tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
        closeAgentTab: close,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test', tabId: 'user-tab' }), view);
    agent.end('l');
    await expect(agent.closeCreatedTab('c', 'p', 'user-tab', view, new AbortController().signal)).rejects.toThrow(
        'created by this chat'
    );
    expect(close).not.toHaveBeenCalled();
});

it.each(['unchanged', 'frame replaced', 'document reloaded', 'different file'])(
    'revalidates a selected file across leases: %s',
    async change => {
        let attached = false;
        let url = 'file:///fixture/selected.html';
        const debug = Object.assign(new EventEmitter(), {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string) =>
                method === 'Page.getFrameTree'
                    ? { frameTree: { frame: { id: 'root', url, loaderId: 'fixture' } } }
                    : {},
        });
        const frame = { processId: 1, frameToken: 'selected', detached: false };
        const contents = Object.assign(new EventEmitter(), {
            debugger: debug,
            mainFrame: frame,
            isDestroyed: () => false,
            getURL: () => url,
            getTitle: () => 'Fixture',
        });
        const view = {
            agentTab: () => ({ id: 'tab', contents }),
            tabDebugger: () => tabDebuggerFor(contents),
            agentVisible: () => true,
            agentChanged: () => {},
        } as unknown as BrowserViews;
        const agent = new BrowserAgent(() => {});
        await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
        agent.end('l');
        await vi.waitFor(() => expect(attached).toBe(false));
        if (change === 'frame replaced') frame.frameToken = 'other';
        if (change === 'document reloaded') contents.emit('did-start-navigation', {}, url, false, true);
        if (change === 'different file') url = 'file:///fixture/other.html';
        await agent.execute(
            { ...request({ type: 'open', url: 'https://example.test', resume: true }), leaseId: 'next' },
            view
        );
        const context = await agent.execute({ ...request({ type: 'context' }), leaseId: 'next' }, view);
        expect(context.top.kind).toBe(change === 'unchanged' ? 'local-file' : 'opaque');
        agent.end('next');
    }
);

it('keeps a handed-off tab isolated when debugger detach fails', async () => {
    let attached = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            throw new Error('detach failed');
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'context' }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    await vi.waitFor(() => expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' }));
    const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow(BROWSER_ERROR.paused);
});

it('keeps a handed-off tab isolated when the renderer is lost during cleanup', async () => {
    let attached = false;
    const cleanup = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string, params?: { autoAttach?: boolean }) => {
            if (method === 'Target.setAutoAttach' && params?.autoAttach === false) {
                started.resolve();
                await cleanup.promise;
            }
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'context' }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    await started.promise;
    contents.emit('render-process-gone');
    cleanup.resolve();
    await vi.waitFor(() => expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'cleanup' }));
    expect(attached).toBe(true);
});

it('ignores duplicate retries while a dialog dismissal is pending', async () => {
    let attached = false;
    let dismissals = 0;
    const pending = Promise.withResolvers<void>();
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (method === 'Page.handleJavaScriptDialog') {
                dismissals++;
                await pending.promise;
                debug.emit('message', {}, 'Page.javascriptDialogClosed', {});
            }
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm' });
    agent.end('l');
    expect(view.agentState?.('tab')).toEqual({ phase: 'isolated', isolation: 'dialog', retryAvailable: false });
    view.onAgentCommand?.('tab', 'retry');
    view.onAgentCommand?.('tab', 'retry');
    expect(dismissals).toBe(1);
    pending.resolve();
    await vi.waitFor(() => expect(view.agentState?.('tab')).toBeUndefined());
    expect(attached).toBe(false);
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
        tabDebugger: () => tabDebuggerFor(contents),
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
        tabDebugger: () => tabDebuggerFor(contents),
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
    await waitForActionEvent(pressed, click);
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
        tabDebugger: () => tabDebuggerFor(contents),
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
        error: BROWSER_ERROR.userIntervened,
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
            tabDebugger: () => tabDebuggerFor(contents),
            agentVisible: () => true,
            agentChanged: () => undefined,
        } as unknown as BrowserViews;
        const agent = new BrowserAgent(() => {});
        await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
        const drag = agent.execute(
            request({ type: 'drag', from: { x: 10, y: 20 }, to: { x: 100, y: 20 }, steps: 2 }),
            view
        );
        await waitForActionEvent(moveStarted, drag);
        onMouse?.(undefined, { type: 'mouseMove', movementX: 0, movementY: 0 });
        await waitForActionEvent(released, drag);
        expect(events).toEqual(['mouseMove', 'mouseDown', 'mouseMove', 'dragCancel', 'mouseUp']);
        finishCancellation();
        await expect(drag).rejects.toThrow(error);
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
        tabDebugger: () => tabDebuggerFor(contents),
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
        tabDebugger: () => tabDebuggerFor(contents),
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

it.each(['secure', 'unsupported', 'ambiguous', 'interrupted'] as const)(
    'checks selection before focus and detects interruption after selection: %s',
    async scenario => {
        let recording = true;
        let index = 0;
        let backendNodeId = 0;
        let attached = false;
        let finishSelection!: () => void;
        let selectionStarted!: () => void;
        const waiting = new Promise<void>(resolve => {
            finishSelection = resolve;
        });
        const started = new Promise<void>(resolve => {
            selectionStarted = resolve;
        });
        const focus = vi.fn();
        const scroll = vi.fn();
        let selections = 0;
        const contents = {
            debugger: {
                attach: () => {
                    attached = true;
                },
                detach: () => {
                    attached = false;
                },
                isAttached: () => attached,
                sendCommand: async (
                    method: string,
                    params: { backendNodeId?: number; functionDeclaration?: string }
                ) => {
                    if (recording) {
                        const entry = recorded.initialRecording[index++];
                        if (!('result' in entry)) throw new Error('Out of process');
                        return entry.result;
                    }
                    if (method === 'DOM.resolveNode') {
                        backendNodeId = params.backendNodeId!;
                        return { object: { objectId: 'target' } };
                    }
                    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration === SELECT_TEXT_FUNCTION) {
                        selections++;
                        if (scenario !== 'interrupted') return { result: { value: scenario } };
                        if (selections === 2) {
                            selectionStarted();
                            await waiting;
                        }
                        return { result: { value: 'ok' } };
                    }
                    if (method === 'Runtime.callFunctionOn')
                        return { result: { value: { connected: true, disabled: false, visible: true } } };
                    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
                    if (method === 'Page.getLayoutMetrics')
                        return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
                    if (method === 'DOM.getNodeForLocation') return { backendNodeId };
                    if (method === 'DOM.focus') focus();
                    if (method === 'DOM.scrollIntoViewIfNeeded') scroll();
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
            tabDebugger: () => tabDebuggerFor(contents),
            agentVisible: () => true,
            agentChanged: () => undefined,
        } as unknown as BrowserViews;
        const agent = new BrowserAgent(() => {});
        await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
        await agent.execute(request({ type: 'observe' }), view);
        recording = false;
        const pending = agent.execute(request({ type: 'selectText', ref: 1, text: 'hello' }), view);
        if (scenario === 'interrupted') {
            await waitForActionEvent(started, pending);
            view.onAgentInput?.(contents as unknown as WebContents);
            finishSelection();
            await expect(pending).rejects.toThrow(BROWSER_ERROR.userIntervened);
            expect(focus).toHaveBeenCalledOnce();
            expect(selections).toBe(2);
        } else {
            const error =
                scenario === 'secure'
                    ? 'Secure fields'
                    : scenario === 'unsupported'
                      ? 'does not support'
                      : 'match exactly once';
            await expect(pending).rejects.toThrow(error);
            expect(focus).not.toHaveBeenCalled();
            expect(selections).toBe(1);
        }
        expect(scroll).not.toHaveBeenCalled();
        agent.end('l');
    }
);

it.each([
    ['typing', { type: 'type', ref: 1, text: 'hello' }],
    ['a key press', { type: 'key', ref: 1, key: 'Enter' }],
    ['text selection', { type: 'selectText', ref: 1, text: 'hello' }],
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
            sendCommand: async (
                method: string,
                params: { backendNodeId?: number; objectGroup?: string; functionDeclaration?: string }
            ) => {
                if (recording) {
                    const entry = recorded.initialRecording[index++];
                    if (!('result' in entry)) throw new Error('Out of process');
                    return entry.result;
                }
                if (method.startsWith('Input.')) input.push(method);
                if (params?.functionDeclaration === SELECT_TEXT_FUNCTION) return { result: { value: 'ok' } };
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
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'observe' }), view);
    recording = false;
    const pending = agent.execute(request(action), view);
    await waitForActionEvent(focusStarted, pending);
    view.onAgentInput?.(contents as unknown as WebContents);
    finishFocus();
    await expect(pending).rejects.toThrow(BROWSER_ERROR.userIntervened);
    expect(input).toEqual([]);
    expect(objectGroups.size).toBe(0);
    expect(attached).toBe(true);
    expect(view.agentState?.('tab')).toEqual({ phase: 'active' });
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
        tabDebugger: () => tabDebuggerFor(contents),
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
    const events = new EventEmitter();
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
        on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener),
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Fixture',
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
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
    await waitForActionEvent(focusing, pending);
    events.emit('did-start-navigation', undefined, 'https://example.test/next', false, true);
    finishFocus();
    await expect(pending).rejects.toThrow(BROWSER_ERROR.staleRef(ref));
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
            tabDebugger: () => tabDebuggerFor(contents),
            agentVisible: () => true,
            agentChanged: () => undefined,
        } as unknown as BrowserViews;
        const agent = new BrowserAgent((_id, state) => states.push(state));
        await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
        await agent.execute(request({ type: 'observe' }), view);
        recording = false;
        const pending = agent.execute(request({ type: 'type', ref: 1, text: 'hello' }), view);
        await waitForActionEvent(started, pending);
        view.onAgentCommand?.('tab', 'pause');
        await vi.advanceTimersByTimeAsync(2_001);
        expect({ attached, states }).toEqual({ attached: true, states: ['paused', 'ended'] });
        const next = { ...request({ type: 'open', url: 'https://example.test' }), leaseId: 'next' };
        await expect(agent.execute(next, view)).rejects.toThrow('Browser debugger is unavailable');
        resolveNode({ object: { objectId: 'old-target' } });
        await expect(pending).rejects.toThrow(BROWSER_ERROR.paused);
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
        tabDebugger: (id: string) => {
            const found = tabs.find(tab => tab.id === id);
            return found ? tabDebuggerFor(found.contents) : undefined;
        },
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
            await waitForActionEvent(fixture.started, fixture.pending);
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
            await expect(fixture.pending).rejects.toThrow(BROWSER_ERROR.paused);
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
        await waitForActionEvent(fixture.started, fixture.pending);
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

it.each([
    ['https://other.test', 2],
    ['https://example.test', 1],
])('resumes at %s after a completed handoff', async (destination, loads) => {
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
        loadURL: vi.fn(async (address: string) => {
            url = address;
        }),
        getURL: () => url,
        getTitle: () => 'Example',
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    expect(view.agentState?.('tab')).toEqual({ phase: 'handed_off' });
    const next = { ...request({ type: 'open', url: destination }), leaseId: 'next' };
    await expect(agent.execute(next, view)).rejects.toThrow(BROWSER_ERROR.paused);
    view.onAgentCommand?.('tab', 'done');
    expect(view.agentState?.('tab')).toBeUndefined();
    expect(await agent.execute(next, view)).toMatchObject({
        url: destination,
        text: 'The user completed the handoff',
    });
    expect(contents.loadURL).toHaveBeenCalledTimes(loads);
    agent.end('next');
});

it('removes pending history-navigation listeners when control ends', async () => {
    let attached = false;
    const started = Promise.withResolvers<void>();
    const contents = Object.assign(new EventEmitter(), {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
        },
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        navigationHistory: { canGoBack: () => true, goBack: () => started.resolve() },
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const pending = agent.execute(request({ type: 'navigate', history: 'back' }), view);
    await waitForActionEvent(started.promise, pending);
    expect(contents.listenerCount('did-stop-loading')).toBe(1);
    agent.end('l');
    await expect(pending).rejects.toThrow();
    expect(contents.listenerCount('did-stop-loading')).toBe(0);
    expect(contents.listenerCount('destroyed')).toBe(0);
});

it('keeps the lease busy until an asynchronous capture finishes', async () => {
    let attached = false;
    let captureStarted = Promise.withResolvers<void>();
    let capture = Promise.withResolvers<{ toPNG: () => Buffer }>();
    const contents = {
        debugger: {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async () => ({}),
        },
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
        isDestroyed: () => false,
        loadURL: async () => undefined,
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        capturePage: () => {
            captureStarted.resolve();
            return capture.promise;
        },
    };
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => undefined,
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const pending = agent.execute(request({ type: 'screenshot' }), view);
    await waitForActionEvent(captureStarted.promise, pending);
    await expect(agent.execute(request({ type: 'find', text: 'Example' }), view)).rejects.toThrow(
        'Browser tab is busy'
    );
    capture.resolve({ toPNG: () => Buffer.from('image') });
    expect((await pending).image?.mimeType).toBe('image/png');
    captureStarted = Promise.withResolvers<void>();
    capture = Promise.withResolvers<{ toPNG: () => Buffer }>();
    const cancelled = agent.execute(request({ type: 'screenshot' }), view);
    const rejected = expect(cancelled).rejects.toThrow();
    await waitForActionEvent(captureStarted.promise, cancelled);
    agent.end('l');
    capture.resolve({ toPNG: () => Buffer.from('image') });
    await rejected;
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
        tabDebugger: () => tabDebuggerFor(contents),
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
                tabDebugger: () => tabDebuggerFor(contents),
                agentVisible: () => true,
                agentChanged: () => undefined,
            } as unknown as BrowserViews;
            const agent = new BrowserAgent(() => {});
            await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
            const click = agent.execute(request({ type: 'click', target: { x: 10, y: 20 } }), view);
            await waitForActionEvent(pressed, click);
            view.onAgentCommand?.('tab', 'pause');
            agent.end('l');
            await vi.advanceTimersByTimeAsync(2_001);
            await expect(click).rejects.toThrow('timed out');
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
        tabDebugger: () => tabDebuggerFor(contents),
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

/** A tab whose debugger records what the agent sends, and a view that records who has the debugger when. */
const textOf = (result: unknown) => (result as { text?: string }).text ?? '';

function sizedTab(scale = 1, zoom = 1) {
    let attached = false;
    const calls: string[] = [];
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    let captureData = 'cG5n';
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            if (attached) throw new Error('Another debugger is attached');
            attached = true;
            calls.push('attach');
        },
        detach: () => {
            attached = false;
            calls.push('detach');
        },
        isAttached: () => attached,
        sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
            sent.push({ method, params });
            if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 12, pageY: 34, zoom } };
            if (method === 'Page.captureScreenshot')
                return { data: params.format === 'jpeg' ? '/9j/2Q==' : captureData };
            return {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
        getZoomFactor: () => zoom,
        capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from('image') })),
    });
    const session = new TabDebugger(contents as unknown as WebContents);
    const emulation = new TabEmulation(contents as unknown as WebContents, session);
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => session,
        agentVisible: () => true,
        agentChanged: () => {},
        agentInputScale: () => scale,
        agentSetViewport: (
            _id: string,
            next: { width: number; height: number; mobile: boolean; deviceScaleFactor: number } | undefined
        ) => {
            emulation.set(next, scale);
            calls.push(next ? `set ${next.width}x${next.height}` : 'reset');
        },
        agentViewport: () => {
            const viewport = emulation.viewport;
            return {
                ...(viewport && { viewport }),
                width: viewport?.width ?? 700,
                height: viewport?.height ?? 500,
                deviceScaleFactor: viewport?.deviceScaleFactor ?? 2,
            };
        },
    } as unknown as BrowserViews;
    return { view, contents, session, emulation, calls, sent, setCaptureData: (data: string) => (captureData = data) };
}

it('shares one debugger session with TabEmulation so a tab’s size survives an agent’s arrival and departure', async () => {
    const { view, calls, emulation, contents } = sizedTab();
    emulation.set({ width: 402, height: 874, mobile: true, deviceScaleFactor: 3 }, 1);
    expect(calls).toEqual(['attach']);
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    // Agent reuses the shared session with no detach or re-attach.
    expect(calls).toEqual(['attach']);
    expect(emulation.viewport).toEqual({ width: 402, height: 874, mobile: true, deviceScaleFactor: 3 });
    agent.end('l');
    // Leaving the lease keeps the shared session attached for the tab's emulated size.
    expect(calls).toEqual(['attach']);
    expect(contents.debugger.isAttached()).toBe(true);
    expect(emulation.viewport).toEqual({ width: 402, height: 874, mobile: true, deviceScaleFactor: 3 });
    emulation.set(undefined, 1);
    expect(calls).toEqual(['attach', 'detach']);
    expect(contents.debugger.isAttached()).toBe(false);
});

it('refuses to attach when an unknown external debugger holds the tab', async () => {
    const { view, contents } = sizedTab();
    // Something outside TabDebugger attached directly to the WebContents debugger.
    contents.debugger.attach();
    const agent = new BrowserAgent(() => {});
    await expect(agent.execute(request({ type: 'open', url: 'https://example.test' }), view)).rejects.toThrow(
        BROWSER_ERROR.debuggerUnavailable
    );
    expect(contents.debugger.isAttached()).toBe(true);
});

it('sets, reads and resets the size the page is drawn at', async () => {
    const { view, calls, sent } = sizedTab();
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const set = await agent.execute(
        request({ type: 'viewport', width: 393, height: 852, mobile: true, deviceScaleFactor: 3 }),
        view
    );
    expect(textOf(set)).toBe('Viewport set to 393x852 at 3x, mobile');
    expect(calls).toContain('set 393x852');
    // A frame is drawn before the answer, so what follows reads the page at its new size.
    expect(sent.some(call => call.method === 'Runtime.evaluate')).toBe(true);
    const read = await agent.execute(request({ type: 'viewport' }), view);
    expect(JSON.parse(textOf(read))).toEqual({
        width: 393,
        height: 852,
        deviceScaleFactor: 3,
        mobile: true,
        emulated: true,
    });
    const reset = await agent.execute(request({ type: 'viewport', reset: true }), view);
    expect(textOf(reset)).toBe('Viewport follows the panel, 700x500 at 2x');
    expect(calls.at(-1)).toBe('reset');
    expect(JSON.parse(textOf(await agent.execute(request({ type: 'viewport' }), view))).emulated).toBe(false);
    agent.end('l');
});

it('sets a size with a desktop user agent and no ratio of its own when only the size is given', async () => {
    const { view } = sizedTab();
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    const set = await agent.execute(request({ type: 'viewport', width: 1000, height: 700 }), view);
    expect(textOf(set)).toBe('Viewport set to 1000x700 at 1x');
    agent.end('l');
});

it('moves a point of the page to the view when the page is drawn smaller than itself', async () => {
    const { view, sent } = sizedTab(0.5);
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'hover', target: { x: 100, y: 60 } }), view);
    const moves = sent.filter(call => call.method === 'Input.dispatchMouseEvent');
    expect(moves.at(-1)?.params).toMatchObject({ type: 'mouseMoved', x: 50, y: 30 });
    agent.end('l');
});

it('leaves a point where it is when the page is drawn at its own size', async () => {
    const { view, sent } = sizedTab(1);
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'hover', target: { x: 100, y: 60 } }), view);
    const moves = sent.filter(call => call.method === 'Input.dispatchMouseEvent');
    expect(moves.at(-1)?.params).toMatchObject({ type: 'mouseMoved', x: 100, y: 60 });
    agent.end('l');
});

it('captures a scaled-down page through the compositor rather than the shrunk view', async () => {
    const { view, contents, sent, setCaptureData } = sizedTab(0.5, 1.5);
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    await agent.execute(request({ type: 'screenshot' }), view);
    expect(contents.capturePage).not.toHaveBeenCalled();
    expect(sent.at(-1)).toEqual({
        method: 'Page.captureScreenshot',
        params: { format: 'png', captureBeyondViewport: false },
    });
    await agent.execute(request({ type: 'screenshot', clip: { x: 100, y: 40, width: 200, height: 80 } }), view);
    expect(contents.capturePage).not.toHaveBeenCalled();
    expect(sent.at(-1)).toEqual({
        method: 'Page.captureScreenshot',
        params: {
            format: 'png',
            captureBeyondViewport: false,
            clip: { x: 168, y: 111, width: 300, height: 120, scale: 1 },
        },
    });
    setCaptureData('A'.repeat(MAX_BROWSER_IMAGE_CHARS + 1));
    const jpegShot = await agent.execute(request({ type: 'screenshot' }), view);
    expect(jpegShot.image).toEqual({ mimeType: 'image/jpeg', data: '/9j/2Q==' });
    agent.end('l');

    const unscaled = sizedTab(1, 1.5);
    await agent.execute(request({ type: 'open', url: 'https://example.test' }), unscaled.view);
    await agent.execute(
        request({ type: 'screenshot', clip: { x: 100, y: 40, width: 200, height: 80 } }),
        unscaled.view
    );
    expect(unscaled.contents.capturePage).toHaveBeenLastCalledWith({ x: 150, y: 60, width: 300, height: 120 });
    agent.end('l');
});

it('waits for the preview to become visible after announcing control before navigating', async () => {
    const { view, contents } = sizedTab();
    const loadURL = vi.spyOn(contents, 'loadURL');
    let visible = false;
    let notify = () => {};
    (view as unknown as { agentVisible: () => boolean }).agentVisible = () => visible;
    (view as unknown as { agentChanged: () => void }).agentChanged = () => {
        setTimeout(() => {
            visible = true;
            notify();
        }, 0);
    };
    (view as unknown as { waitForAgentSurface: () => Promise<boolean> }).waitForAgentSurface = () =>
        new Promise<boolean>(resolve => {
            if (visible) resolve(true);
            else notify = () => resolve(visible);
        });
    const agent = new BrowserAgent(() => {});
    const result = await agent.execute(request({ type: 'open', url: 'https://example.test' }), view);
    expect(result.url).toBe('https://example.test');
    expect(loadURL).toHaveBeenCalledWith('https://example.test');
    agent.end('l');
});

it('releases the new lease and debugger when the tab stays invisible on open', async () => {
    const { view, contents } = sizedTab();
    const loadURL = vi.spyOn(contents, 'loadURL');
    (view as unknown as { agentVisible: () => boolean }).agentVisible = () => false;
    (view as unknown as { waitForAgentSurface: () => Promise<boolean> }).waitForAgentSurface = async () => false;
    const agent = new BrowserAgent(() => {});
    await expect(agent.execute(request({ type: 'open', url: 'https://example.test' }), view)).rejects.toThrow(
        BROWSER_ERROR.tabHidden
    );
    expect(loadURL).not.toHaveBeenCalled();
    expect(agent.viewForLease('l')).toBeUndefined();
    expect(view.agentState?.('tab')).toBeUndefined();
    expect(contents.debugger.isAttached()).toBe(false);
});

it('releases a user-attached tab for other chats after its lease ends while rejecting concurrent attaches', async () => {
    const { view, contents } = sizedTab();
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);

    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test', attachSelected: true }),
                leaseId: 'other-active',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow(BROWSER_ERROR.otherChat);

    agent.end('l');
    await vi.waitFor(() => expect(contents.debugger.isAttached()).toBe(false));

    const attached = await agent.execute(
        {
            ...request({ type: 'open', url: 'https://example.test', tabId: 'tab' }),
            leaseId: 'other-idle',
            chatId: 'other',
        },
        view
    );
    expect(attached.tabId).toBe('tab');
    agent.end('other-idle');
});

it('keeps created tabs exclusive even after the same chat reattaches via attachSelected', async () => {
    const { view, contents } = sizedTab();
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'https://example.test', newTab: true }), view);
    agent.end('l');
    await vi.waitFor(() => expect(contents.debugger.isAttached()).toBe(false));

    await agent.execute(
        { ...request({ type: 'open', url: 'https://example.test', attachSelected: true }), leaseId: 'reattach' },
        view
    );
    agent.end('reattach');
    await vi.waitFor(() => expect(contents.debugger.isAttached()).toBe(false));

    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test', attachSelected: true }),
                leaseId: 'other',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow(BROWSER_ERROR.otherChat);
});

it('preserves the previous owner attachment when a cross-chat takeover fails validation or debugger attach', async () => {
    const url = 'file:///fixture/page.html';
    let attached = false;
    let blockAttach = false;
    let failEnable = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            if (blockAttach) throw new Error('attach blocked');
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async (method: string) => {
            if (failEnable && method === 'Runtime.enable') throw new Error('enable failed');
            return method === 'Page.getFrameTree'
                ? { frameTree: { frame: { id: 'root', url, loaderId: 'fixture' } } }
                : {};
        },
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        mainFrame: { processId: 1, frameToken: 'selected', detached: false },
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => 'Fixture',
    });
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => tabDebuggerFor(contents),
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    agent.end('l');
    await vi.waitFor(() => expect(attached).toBe(false));

    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url, tabId: 'tab' }),
                leaseId: 'other-local',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow(BROWSER_ERROR.localAttachmentRequired);

    blockAttach = true;
    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url, attachSelected: true }),
                leaseId: 'other-attach',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow('attach blocked');
    blockAttach = false;

    failEnable = true;
    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url, attachSelected: true }),
                leaseId: 'other-enable',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow('enable failed');
    failEnable = false;
    await vi.waitFor(() => expect(attached).toBe(false));

    await agent.execute({ ...request({ type: 'open', url, resume: true }), leaseId: 'resumed' }, view);
    const context = await agent.execute({ ...request({ type: 'context' }), leaseId: 'resumed' }, view);
    expect(context.top.kind).toBe('local-file');
    agent.end('resumed');
});

it('refuses cross-chat takeover of a user-attached tab while isolated or pending handoff', async () => {
    const { view, contents } = sizedTab();
    const agent = new BrowserAgent(() => {});
    await agent.execute(request({ type: 'open', url: 'about:blank', attachSelected: true }), view);
    await agent.execute(request({ type: 'handoff', reason: 'authentication' }), view);
    agent.end('l');
    await vi.waitFor(() => expect(contents.debugger.isAttached()).toBe(false));

    await expect(
        agent.execute(
            {
                ...request({ type: 'open', url: 'https://example.test', attachSelected: true }),
                leaseId: 'other',
                chatId: 'other',
            },
            view
        )
    ).rejects.toThrow(BROWSER_ERROR.otherChat);
});
