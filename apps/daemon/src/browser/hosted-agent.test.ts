import { expect, it } from 'bun:test';
import { BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import recorded from '../../../desktop/scripts/fixtures/browser-observation/recorded.json';
import { BrowserBroker } from './broker';
import { HostedTab } from './hosted';

import type { BrowserConnection } from './broker';

it('reads a granted hosted target without a viewer and drops a held reply after revocation', async () => {
    const broker = new BrowserBroker();
    const owner = { runId: 'r', chatId: 'p' };
    let active = true;
    let index = 0;
    let held = false;
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>(resolve => {
        reached = resolve;
    });
    const pipe = {
        send: async (method: string, _params: object, session: string) => {
            if (method === 'Page.getFrameTree')
                return {
                    frameTree: {
                        frame: {
                            id: 'target',
                            loaderId: 'doc',
                            url: 'https://example.test/',
                            securityOrigin: 'https://example.test',
                        },
                    },
                };
            if (method === 'Target.getTargetInfo') return { targetInfo: { title: 'Fixture', url: 'about:blank' } };
            if (held && method === 'Page.getLayoutMetrics') {
                reached();
                await new Promise<void>(resolve => {
                    release = resolve;
                });
            }
            const entry = recorded.initialRecording[index++];
            expect(method).toBe(entry.method);
            expect(session.length).toBeGreaterThan(0);
            if (!('result' in entry)) throw new Error('Frame is in another process');
            return entry.result;
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    const check = () => {
        if (!active) throw new Error('attachment ended');
    };
    const permit = await tab.agentContext(check);
    const connection: BrowserConnection = {
        close: () => {
            active = false;
        },
        send: message => {
            if (message.type === 'end') {
                active = false;
                return;
            }
            if (message.type !== 'action') return;
            if (message.action.type === 'open') {
                broker.reply(connection, message.leaseId, message.actionId, tab.agentOpened());
            } else if (message.action.type === 'observe') {
                void tab.agentObservation(message.action, check, permit).then(
                    result => broker.reply(connection, message.leaseId, message.actionId, result),
                    error => broker.reply(connection, message.leaseId, message.actionId, undefined, error.message)
                );
            }
        },
    };
    const { leaseId } = await broker.openAttached(owner, 'p', 'about:blank', new AbortController().signal, connection, {
        type: 'hello',
        version: BROWSER_CONTRACT_VERSION,
        actions: ['open', 'observe'],
    });
    const observed = await broker.action(owner, leaseId, { type: 'observe' }, new AbortController().signal);
    expect(observed.result.text).toContain('button (collapsed) "Menu"');
    expect(observed.result.text).not.toContain('not-for-output');
    await expect(
        broker.action({ ...owner, runId: 'foreign' }, leaseId, { type: 'observe' }, new AbortController().signal)
    ).rejects.toThrow('unavailable');
    index = 0;
    held = true;
    const pending = broker.action(owner, leaseId, { type: 'observe' }, new AbortController().signal);
    const rejected = pending.then(
        () => undefined,
        error => error as Error
    );
    await waiting;
    broker.releaseAttachment(connection);
    release();
    expect((await rejected)?.message).toContain('attachment ended');
    expect(broker.valid(owner, leaseId)).toBe(false);
    broker.stop();
});

it('keeps Desktop registered and prevents fallback from a hosted grant', async () => {
    const broker = new BrowserBroker();
    const owner = { runId: 'r', chatId: 'p' };
    const greeting = { type: 'hello' as const, version: BROWSER_CONTRACT_VERSION, actions: ['open', 'observe'] };
    const native: BrowserConnection = {
        send: () => {
            throw new Error('Unexpected Desktop dispatch');
        },
        close: () => {},
    };
    broker.connect(native);
    broker.hello(native, greeting);
    const hosted: BrowserConnection = {
        close: () => {},
        send: message => {
            if (message.type === 'action')
                broker.reply(hosted, message.leaseId, message.actionId, {
                    url: 'about:blank',
                    title: '',
                    generation: 0,
                });
        },
    };
    const { leaseId } = await broker.openAttached(
        owner,
        'p',
        'about:blank',
        new AbortController().signal,
        hosted,
        greeting
    );
    expect(broker.connected).toBe(true);
    await expect(broker.open(owner, 'about:blank', new AbortController().signal)).rejects.toThrow(
        'already has an attachment'
    );
    expect(broker.valid(owner, leaseId)).toBe(true);
    broker.state(hosted, leaseId, 'paused');
    expect(broker.canAct(owner, leaseId)).toBe(false);
    broker.releaseAttachment(hosted);
    expect(broker.connected).toBe(true);
    expect(() => broker.selectedAttachedOpening(owner)).toThrow('Browser attachment is unavailable');
    broker.closeRun(owner.runId);
    expect(broker.selectedAttachedOpening(owner)).toBeUndefined();
    broker.stop();
});

it('proves only a stable top-only web context complete and excludes opaque or framed scopes', async () => {
    let frameTree: unknown = {
        frame: {
            id: 'target',
            loaderId: 'doc1',
            url: 'https://example.test/page',
            securityOrigin: 'https://example.test',
        },
    };
    const pipe = { send: async () => ({ frameTree }) };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    const top = await tab.agentContext(() => {});
    expect(top.complete).toBe(true);
    expect(top.top).toMatchObject({ kind: 'site', origin: 'https://example.test' });
    expect(top.frames).toEqual([]);
    frameTree = {
        frame: { id: 'target', url: 'https://example.test/page', securityOrigin: 'https://example.test' },
        childFrames: [{ frame: { id: 'child', url: 'data:text/html,secret', securityOrigin: '://' } }],
    };
    const framed = await tab.agentContext(() => {});
    expect(framed.complete).toBe(false);
    expect(framed.frames).toEqual([{ kind: 'opaque', generation: framed.generation }]);
    frameTree = { frame: { id: 'target', url: 'about:blank', securityOrigin: '://' } };
    expect((await tab.agentContext(() => {})).complete).toBe(false);
});

it('revokes the agent before forwarding manual controls', async () => {
    const operations: string[] = [];
    const pipe = {
        send: async (method: string) => {
            operations.push(method);
            return {};
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    tab.onManualInput = () => {
        operations.push('revoked');
    };
    await tab.act({ action: 'open', sessionId: '44444444-4444-4444-8444-444444444444', url: 'https://example.test/' });
    expect(operations).toEqual(['revoked', 'Page.navigate']);
});

it('rejects context if the frame tree changes between its two probes', async () => {
    let sequence = 0;
    const pipe = {
        send: async () => ({
            frameTree: {
                frame: {
                    id: 'target',
                    loaderId: String(++sequence),
                    url: 'https://example.test/',
                    securityOrigin: 'https://example.test',
                },
            },
        }),
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    await expect(tab.agentContext(() => {})).rejects.toThrow('changed');
});

it('refuses page content when its document changes after the approved probe', async () => {
    let loaderId = 'doc1';
    const methods: string[] = [];
    const pipe = {
        send: async (method: string) => {
            methods.push(method);
            if (method !== 'Page.getFrameTree') throw new Error('Page content must not be read');
            return {
                frameTree: {
                    frame: {
                        id: 'target',
                        loaderId,
                        url: 'https://example.test/',
                        securityOrigin: 'https://example.test',
                    },
                },
            };
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    const permit = await tab.agentContext(() => {});
    loaderId = 'doc2';
    await expect(tab.agentObservation({ type: 'observe' }, () => {}, permit)).rejects.toThrow('scope changed');
    expect(methods).toEqual(['Page.getFrameTree', 'Page.getFrameTree', 'Page.getFrameTree', 'Page.getFrameTree']);
});

function keyboardTab() {
    let loaderId = 'doc1';
    const inputs: Array<{ method: string; params: Record<string, unknown> }> = [];
    let onInput: ((method: string, params: Record<string, unknown>) => void) | undefined;
    const pipe = {
        stopped: new AbortController().signal,
        send: async (method: string, params: Record<string, unknown>) => {
            if (method === 'Page.getFrameTree')
                return {
                    frameTree: {
                        frame: {
                            id: 'target',
                            loaderId,
                            url: 'https://example.test/',
                            securityOrigin: 'https://example.test',
                        },
                    },
                };
            inputs.push({ method, params });
            onInput?.(method, params);
            return {};
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    return {
        tab,
        inputs,
        changeDocument: () => {
            loaderId = 'doc2';
        },
        setInput: (handler: typeof onInput) => {
            onInput = handler;
        },
    };
}

it('inserts Unicode and pairs editing key input through the granted focused-document primitive', async () => {
    const { tab, inputs } = keyboardTab();
    const permit = await tab.agentContext(() => {});
    await tab.agentInput({ type: 'type', ref: null, text: 'Hi 世界🙂' }, () => {}, permit);
    await tab.agentInput({ type: 'key', ref: null, key: 'Backspace' }, () => {}, permit);
    expect(inputs.map(entry => [entry.method, entry.params.type ?? entry.params.text])).toEqual([
        ['Input.insertText', 'Hi 世界🙂'],
        ['Input.dispatchKeyEvent', 'keyDown'],
        ['Input.dispatchKeyEvent', 'keyUp'],
    ]);
});

it('rejects stale grants before sending text and rejects stale document permits before input', async () => {
    const { tab, inputs, changeDocument } = keyboardTab();
    const permit = await tab.agentContext(() => {});
    await expect(
        tab.agentInput(
            { type: 'type', ref: null, text: 'blocked' },
            () => {
                throw new Error('revoked');
            },
            permit
        )
    ).rejects.toThrow('revoked');
    changeDocument();
    await expect(tab.agentInput({ type: 'type', ref: null, text: 'blocked' }, () => {}, permit)).rejects.toThrow(
        'scope changed'
    );
    expect(inputs).toEqual([]);
});

it('rejects unsupported refs and oversized agent text without dispatching input', async () => {
    const { tab, inputs } = keyboardTab();
    const permit = await tab.agentContext(() => {});
    await expect(tab.agentInput({ type: 'key', ref: 1, key: 'Tab' }, () => {}, permit)).rejects.toThrow(
        'focused target'
    );
    await expect(
        tab.agentInput({ type: 'type', ref: null, text: 'x'.repeat(16_001) }, () => {}, permit)
    ).rejects.toThrow();
    expect(inputs).toEqual([]);
});

it('releases the original key after takeover and closes an unsafe target when acknowledgement fails', async () => {
    const { tab, inputs, setInput } = keyboardTab();
    const permit = await tab.agentContext(() => {});
    let active = true;
    setInput((_method, params) => {
        if (params.type === 'keyDown') active = false;
    });
    await expect(
        tab.agentInput(
            { type: 'key', ref: null, key: 'Tab' },
            () => {
                if (!active) throw new Error('revoked');
            },
            permit
        )
    ).rejects.toThrow('revoked');
    expect(inputs.map(entry => entry.params.type)).toEqual(['keyDown', 'keyUp']);
    let retired = false;
    tab.onUnsafeInput = async () => {
        retired = true;
    };
    setInput(() => {
        throw new Error('ack failed');
    });
    await expect(tab.agentInput({ type: 'type', ref: null, text: 'unsafe' }, () => {}, permit)).rejects.toThrow(
        'ack failed'
    );
    expect(retired).toBe(true);
});

it('requires displayed revision admission before manual keyboard takeover and text', async () => {
    const { tab, inputs } = keyboardTab();
    let revoked = false;
    tab.onManualInput = () => {
        revoked = true;
    };
    await expect(
        tab.act({ action: 'type', sessionId: '00000000-0000-4000-8000-000000000020', text: 'blocked' }, () => {
            throw new Error('stale revision');
        })
    ).rejects.toThrow('stale revision');
    expect(revoked).toBe(false);
    expect(inputs).toEqual([]);
    await expect(
        tab.act({ action: 'type', sessionId: '00000000-0000-4000-8000-000000000020', text: 'x'.repeat(1025) }, () => ({
            x: 0,
            y: 0,
            width: 100,
            height: 100,
        }))
    ).rejects.toThrow();
    expect(revoked).toBe(false);
    expect(inputs).toEqual([]);
    await tab.act({ action: 'type', sessionId: '00000000-0000-4000-8000-000000000020', text: 'manual' }, () => ({
        x: 0,
        y: 0,
        width: 100,
        height: 100,
    }));
    expect(revoked).toBe(true);
    expect(inputs).toEqual([{ method: 'Input.insertText', params: { text: 'manual' } }]);
});
