import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import recorded from '../../../desktop/scripts/fixtures/browser-observation/recorded.json';
import { BrowserBroker } from './broker';
import { HostedTab } from './hosted-tab';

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
    const permit = await tab.agent.context(check);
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
                broker.reply(connection, message.leaseId, message.actionId, tab.agent.opened());
            } else if (message.action.type === 'observe') {
                void tab.agent.observation(message.action, check, permit).then(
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
    const top = await tab.agent.context(() => {});
    expect(top.complete).toBe(true);
    expect(top.top).toMatchObject({ kind: 'site', origin: 'https://example.test' });
    expect(top.frames).toEqual([]);
    frameTree = {
        frame: { id: 'target', url: 'https://example.test/page', securityOrigin: 'https://example.test' },
        childFrames: [{ frame: { id: 'child', url: 'data:text/html,secret', securityOrigin: '://' } }],
    };
    const framed = await tab.agent.context(() => {});
    expect(framed.complete).toBe(false);
    expect(framed.frames).toEqual([{ kind: 'opaque', generation: framed.generation }]);
    frameTree = { frame: { id: 'target', url: 'about:blank', securityOrigin: '://' } };
    expect((await tab.agent.context(() => {})).complete).toBe(false);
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
    await expect(tab.agent.context(() => {})).rejects.toThrow('changed');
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
    const permit = await tab.agent.context(() => {});
    loaderId = 'doc2';
    await expect(tab.agent.observation({ type: 'observe' }, () => {}, permit)).rejects.toThrow('scope changed');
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
    const permit = await tab.agent.context(() => {});
    await tab.agent.input({ type: 'type', ref: null, text: 'Hi 世界🙂' }, () => {}, permit);
    await tab.agent.input({ type: 'key', ref: null, key: 'Backspace' }, () => {}, permit);
    expect(inputs.map(entry => [entry.method, entry.params.type ?? entry.params.text])).toEqual([
        ['Input.insertText', 'Hi 世界🙂'],
        ['Input.dispatchKeyEvent', 'keyDown'],
        ['Input.dispatchKeyEvent', 'keyUp'],
    ]);
});

it('rejects stale grants before sending text and rejects stale document permits before input', async () => {
    const { tab, inputs, changeDocument } = keyboardTab();
    const permit = await tab.agent.context(() => {});
    await expect(
        tab.agent.input(
            { type: 'type', ref: null, text: 'blocked' },
            () => {
                throw new Error('revoked');
            },
            permit
        )
    ).rejects.toThrow('revoked');
    changeDocument();
    await expect(tab.agent.input({ type: 'type', ref: null, text: 'blocked' }, () => {}, permit)).rejects.toThrow(
        'scope changed'
    );
    expect(inputs).toEqual([]);
});

it('rejects unsupported refs and oversized agent text without dispatching input', async () => {
    const { tab, inputs } = keyboardTab();
    const permit = await tab.agent.context(() => {});
    await expect(tab.agent.input({ type: 'key', ref: 1, key: 'Tab' }, () => {}, permit)).rejects.toThrow(
        'focused target'
    );
    await expect(
        tab.agent.input({ type: 'type', ref: null, text: 'x'.repeat(16_001) }, () => {}, permit)
    ).rejects.toThrow();
    expect(inputs).toEqual([]);
});

it('releases the original key after takeover and closes an unsafe target when acknowledgement fails', async () => {
    const { tab, inputs, setInput } = keyboardTab();
    const permit = await tab.agent.context(() => {});
    let active = true;
    setInput((_method, params) => {
        if (params.type === 'keyDown') active = false;
    });
    await expect(
        tab.agent.input(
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
    await expect(tab.agent.input({ type: 'type', ref: null, text: 'unsafe' }, () => {}, permit)).rejects.toThrow(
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

function captureTab() {
    let loaderId = 'doc1';
    let data = readFileSync(new URL('../../test/fixtures/tool-image-dimensions.jpg', import.meta.url)).toString(
        'base64'
    );
    let width = 800;
    let captures = 0;
    let afterCapture: (() => void | Promise<void>) | undefined;
    const pipe = {
        onEvent: undefined as ((method: string, params: object, session: string) => void) | undefined,
        send: async (method: string, params: object) => {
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
            if (method === 'Page.getLayoutMetrics')
                return { cssVisualViewport: { clientWidth: width, clientHeight: 600 } };
            if (method === 'Runtime.evaluate') return { result: { value: 1 } };
            if (method === 'Page.captureScreenshot') {
                captures++;
                expect(params).toEqual({
                    format: 'jpeg',
                    quality: 65,
                    fromSurface: true,
                    captureBeyondViewport: false,
                });
                await afterCapture?.();
                return { data };
            }
            throw new Error(`Unexpected ${method}`);
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    return {
        tab,
        count: () => captures,
        data: () => data,
        setData: (value: string) => {
            data = value;
        },
        setWidth: (value: number) => {
            width = value;
        },
        change: () => {
            loaderId = 'doc2';
        },
        event: () => pipe.onEvent?.('Page.frameAttached', { frameId: 'child' }, 'root'),
        captured: (callback: typeof afterCapture) => {
            afterCapture = callback;
        },
    };
}

it('returns an unscaled viewport image only under its prior approved scope', async () => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    const result = await fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit);
    expect(result.image).toEqual({ mimeType: 'image/jpeg', data: fixture.data() });
    expect(fixture.count()).toBe(1);
});

it.each([
    { type: 'screenshot', fullPage: true },
    { type: 'screenshot', clip: { x: 0, y: 0, width: 10, height: 10 } },
    { type: 'screenshot', quality: 1 },
])('refuses unsupported screenshot options before capture: %j', async action => {
    const fixture = captureTab();
    await expect(
        fixture.tab.agent.screenshot(action as Parameters<typeof fixture.tab.agent.screenshot>[0], () => {})
    ).rejects.toThrow();
    expect(fixture.count()).toBe(0);
});

it('does not capture for denied or stale document grants or an oversized viewport', async () => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    await expect(
        fixture.tab.agent.screenshot(
            { type: 'screenshot' },
            () => {
                throw new Error('denied');
            },
            permit
        )
    ).rejects.toThrow('denied');
    fixture.setWidth(9000);
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit)).rejects.toThrow('too large');
    fixture.change();
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit)).rejects.toThrow(
        'scope changed'
    );
    expect(fixture.count()).toBe(0);
});

it.each(['malformed', 'x'.repeat(1024 * 1024 + 1)])('rejects invalid or oversized capture payloads', async data => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    fixture.setData(data);
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit)).rejects.toThrow('invalid');
});

it('rejects oversized encoded image dimensions', async () => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    const bytes = Buffer.from(fixture.data(), 'base64');
    const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
    expect(frame).toBeGreaterThan(0);
    bytes.writeUInt16BE(5000, frame + 7);
    bytes.writeUInt16BE(5000, frame + 5);
    fixture.setData(bytes.toString('base64'));
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit)).rejects.toThrow('invalid');
});

it('discards pixels when capture finishes after a document change or navigation event', async () => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    fixture.captured(fixture.change);
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, permit)).rejects.toThrow('changed');
    const current = await fixture.tab.agent.context(() => {});
    fixture.captured(fixture.event);
    await expect(fixture.tab.agent.screenshot({ type: 'screenshot' }, () => {}, current)).rejects.toThrow('changed');
});

it('withholds a held capture after takeover revokes its grant', async () => {
    const fixture = captureTab();
    const permit = await fixture.tab.agent.context(() => {});
    let release!: () => void;
    let started!: () => void;
    const reached = new Promise<void>(resolve => {
        started = resolve;
    });
    fixture.captured(() => {
        started();
        return new Promise<void>(resolve => {
            release = resolve;
        });
    });
    let active = true;
    const pending = fixture.tab.agent.screenshot(
        { type: 'screenshot' },
        () => {
            if (!active) throw new Error('revoked');
        },
        permit
    );
    const outcome = pending.then(
        () => undefined,
        error => error as Error
    );
    await reached;
    active = false;
    release();
    expect((await outcome)?.message).toBe('revoked');
});

function clickTab() {
    const events: string[] = [];
    const points: unknown[] = [];
    let view: Record<string, number> = { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 };
    let loaderId = 'doc';
    let onMouse: ((type: string) => Promise<unknown> | undefined) | undefined;
    const pipe = {
        stopped: new AbortController().signal,
        send: async (method: string, params: Record<string, unknown>, session: string) => {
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
            if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { ...view } };
            if (method === 'Input.dispatchMouseEvent') {
                expect(session).toBe('root');
                events.push(String(params.type));
                points.push([params.type, params.x, params.y]);
                return (await onMouse?.(String(params.type))) ?? {};
            }
            throw new Error('Unexpected command');
        },
    };
    let onCleanup: (() => Promise<unknown>) | undefined;
    const optional = async () => (await onCleanup?.()) ?? {};
    const tab = new HostedTab(
        { ...pipe, optional } as unknown as ConstructorParameters<typeof HostedTab>[0],
        'target',
        'root',
        '156'
    );
    tab.onUnsafeInput = async () => {
        events.push('retired');
    };
    return {
        tab,
        events,
        points,
        setView: (next: Partial<Record<string, number>>) => {
            for (const [key, value] of Object.entries(next)) if (value !== undefined) view[key] = value;
        },
        change: () => {
            loaderId = 'next';
        },
        cleanup: (callback: typeof onCleanup) => {
            onCleanup = callback;
        },
        mouse: (callback: typeof onMouse) => {
            onMouse = callback;
        },
    };
}

it('clicks a viewport CSS point without manual crop normalization', async () => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    await f.tab.agent.click({ type: 'click', target: { x: 400, y: 300 } }, () => {}, permit);
    expect(f.events).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(f.points).toEqual([
        ['mouseMoved', 400, 300],
        ['mousePressed', 400, 300],
        ['mouseReleased', 400, 300],
    ]);
});

it.each([
    { type: 'click', target: { ref: 1 } },
    { type: 'click', target: { x: 1, y: 1 }, count: 2 },
    { type: 'click', target: { x: 1, y: 1 }, button: 'right' },
    { type: 'click', target: { x: 1, y: 1 }, modifiers: ['shift'] },
    { type: 'click', target: { x: NaN, y: 1 } },
    { type: 'click', target: { x: 800, y: 1 } },
    { type: 'click', target: { x: -1, y: 1 } },
    { type: 'click', target: { x: 1, y: 600 } },
    { type: 'click', target: { x: 1, y: 1 }, unsupported: true },
])('rejects unsupported or invalid coordinate clicks without input %j', async action => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    await expect(
        f.tab.agent.click(action as Parameters<typeof f.tab.agent.click>[0], () => {}, permit)
    ).rejects.toThrow();
    expect(f.events).toEqual([]);
});

it('denies stale grants and document permits before pointer dispatch', async () => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    await expect(
        f.tab.agent.click(
            { type: 'click', target: { x: 1, y: 1 } },
            () => {
                throw new Error('denied');
            },
            permit
        )
    ).rejects.toThrow('denied');
    f.change();
    await expect(f.tab.agent.click({ type: 'click', target: { x: 1, y: 1 } }, () => {}, permit)).rejects.toThrow(
        'scope'
    );
    expect(f.events).toEqual([]);
});

it.each([{ clientWidth: 900 }, { pageY: 10 }, { scale: 2 }])(
    'rejects hover geometry changes before pressing %j',
    async geometry => {
        const f = clickTab();
        const permit = await f.tab.agent.context(() => {});
        f.mouse(type => {
            if (type === 'mouseMoved') f.setView(geometry);
            return undefined;
        });
        await expect(f.tab.agent.click({ type: 'click', target: { x: 1, y: 1 } }, () => {}, permit)).rejects.toThrow(
            'viewport changed'
        );
        expect(f.events).toEqual(['mouseMoved']);
    }
);

it('releases the original pressed pointer after takeover without publishing success', async () => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    let active = true;
    f.mouse(type => {
        if (type === 'mousePressed') active = false;
        return undefined;
    });
    await expect(
        f.tab.agent.click(
            { type: 'click', target: { x: 1, y: 1 } },
            () => {
                if (!active) throw new Error('revoked');
            },
            permit
        )
    ).rejects.toThrow('revoked');
    expect(f.events).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
});

it('retires an unsafe target only after attempting release when both pointer acknowledgements fail', async () => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    f.mouse(type => (type === 'mouseMoved' ? undefined : Promise.reject(new Error('ack failed'))));
    await expect(f.tab.agent.click({ type: 'click', target: { x: 1, y: 1 } }, () => {}, permit)).rejects.toThrow(
        'ack failed'
    );
    expect(f.events).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased', 'retired']);
});

it('bounds a hung press and retires after releasing the original pointer', async () => {
    const f = clickTab();
    const permit = await f.tab.agent.context(() => {});
    f.mouse(type => (type === 'mousePressed' ? new Promise(() => {}) : undefined));
    await expect(f.tab.agent.click({ type: 'click', target: { x: 1, y: 1 } }, () => {}, permit)).rejects.toThrow(
        'timed out'
    );
    expect(f.events).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased', 'retired']);
});

it('keeps hover passive during agent control and takes over only on deliberate down', async () => {
    const f = clickTab();
    let revoked = 0;
    const ready = () => ({ x: 0, y: 0, width: 800, height: 600 });
    const sessionId = '44444444-4444-4444-8444-444444444444';
    f.tab.onManualInput = () => {
        revoked++;
        f.tab.onManualInput = undefined;
    };
    await f.tab.act({ action: 'pointer', phase: 'move', sessionId, x: 0.5, y: 0.5 }, ready);
    expect(revoked).toBe(0);
    expect(f.events).toEqual([]);
    await f.tab.act({ action: 'pointer', phase: 'down', button: 'left', sessionId, x: 0.5, y: 0.5 }, ready);
    expect(revoked).toBe(1);
    await f.tab.act({ action: 'pointer', phase: 'move', sessionId, x: 0.6, y: 0.6 }, ready);
    expect(f.events).toEqual(['mouseMoved', 'mousePressed', 'mouseMoved']);
    await f.tab.act({ action: 'pointer', phase: 'cancel', sessionId }, ready);
});

it('refuses an agent click if held-pointer cleanup changes viewport', async () => {
    const f = clickTab();
    const sessionId = '44444444-4444-4444-8444-444444444444';
    await f.tab.act({ action: 'pointer', phase: 'down', button: 'left', sessionId, x: 0.1, y: 0.1 }, () => ({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
    }));
    const permit = await f.tab.agent.context(() => {});
    f.events.length = 0;
    f.cleanup(async () => {
        f.setView({ pageY: 100 });
    });
    await expect(f.tab.agent.click({ type: 'click', target: { x: 400, y: 300 } }, () => {}, permit)).rejects.toThrow(
        'viewport changed'
    );
    expect(f.events).toEqual([]);
});

function navigationTab() {
    const calls: string[] = [];
    let destination = 'https://redirect.test/final';
    let url = 'https://example.test/';
    let loader = 'old';
    let navigate: (() => Promise<unknown>) | undefined;
    let retired = false;
    const pipe = {
        stopped: new AbortController().signal,
        onEvent: undefined as ((method: string, params: object, session: string) => void) | undefined,
        send: async (method: string) => {
            calls.push(method);
            if (method === 'Page.getFrameTree')
                return { frameTree: { frame: { id: 'target', loaderId: loader, url } } };
            if (method === 'Page.navigate') {
                url = destination;
                loader = 'new';
                pipe.onEvent?.('Page.lifecycleEvent', { name: 'load', frameId: 'target', loaderId: loader }, 'root');
                return navigate ? await navigate() : { frameId: 'target', loaderId: loader };
            }
            if (method === 'Target.getTargetInfo') return { targetInfo: { url, title: 'Redirect title' } };
            return {};
        },
    };
    const tab = new HostedTab(pipe as unknown as ConstructorParameters<typeof HostedTab>[0], 'target', 'root', '156');
    tab.onUnsafeInput = async () => {
        retired = true;
    };
    return {
        tab,
        calls,
        retired: () => retired,
        destination: (value: string) => {
            destination = value;
        },
        navigate: (callback: typeof navigate) => {
            navigate = callback;
        },
    };
}

it('returns only committed redirect metadata for the same granted target', async () => {
    const f = navigationTab();
    const result = await f.tab.agent.navigate('https://example.test/approved', () => {});
    expect(result).toEqual({
        url: 'https://redirect.test/final',
        title: 'Redirect title',
        generation: 0,
        tabId: 'target',
    });
    expect(f.calls).not.toContain('Page.captureScreenshot');
    expect(f.calls).not.toContain('Accessibility.getFullAXTree');
    expect(f.retired()).toBe(false);
});

it.each(['file:///private', 'javascript:alert(1)', 'https://user:pass@example.test/'])(
    'refuses unsupported navigation before dispatch: %s',
    async url => {
        const f = navigationTab();
        await expect(f.tab.agent.navigate(url, () => {})).rejects.toThrow();
        expect(f.calls).toEqual([]);
        expect(f.retired()).toBe(false);
    }
);

it('drops a revoked navigation acknowledgement and retires its original target', async () => {
    const f = navigationTab();
    let active = true;
    let release!: (result: unknown) => void;
    let started!: () => void;
    const reached = new Promise<void>(resolve => {
        started = resolve;
    });
    f.navigate(() => {
        started();
        return new Promise(resolve => {
            release = resolve;
        });
    });
    const pending = f.tab.agent.navigate('https://example.test/approved', () => {
        if (!active) throw new Error('revoked');
    });
    const outcome = pending.then(
        () => undefined,
        error => error as Error
    );
    await reached;
    active = false;
    release({ frameId: 'target', loaderId: 'new' });
    expect((await outcome)?.message).toBe('revoked');
    expect(f.retired()).toBe(true);
    expect(f.calls).not.toContain('Target.getTargetInfo');
});

it('refuses failed download navigation without returning destination content', async () => {
    const f = navigationTab();
    f.navigate(async () => ({ frameId: 'target', loaderId: 'new', isDownload: true }));
    await expect(f.tab.agent.navigate('https://example.test/approved', () => {})).rejects.toThrow('open this page');
    expect(f.retired()).toBe(true);
    expect(f.calls).not.toContain('Target.getTargetInfo');
});

it('refuses an opaque committed redirect and retires its original target', async () => {
    const f = navigationTab();
    f.destination('data:text/html,unapproved');
    await expect(f.tab.agent.navigate('https://example.test/approved', () => {})).rejects.toThrow('destination');
    expect(f.retired()).toBe(true);
    expect(f.calls).not.toContain('Target.getTargetInfo');
});

it('suppresses a superseded navigation reply and retires its original target', async () => {
    const f = navigationTab();
    let release!: (result: unknown) => void;
    let started!: () => void;
    const reached = new Promise<void>(resolve => {
        started = resolve;
    });
    f.navigate(() => {
        started();
        return new Promise(resolve => {
            release = resolve;
        });
    });
    const pending = f.tab.agent.navigate('https://example.test/first', () => {});
    const outcome = pending.then(
        () => undefined,
        error => error as Error
    );
    await reached;
    f.navigate(undefined);
    await f.tab.agent.navigate('https://example.test/second', () => {});
    release({ frameId: 'target', loaderId: 'new' });
    expect((await outcome)?.message).toContain('superseded');
    expect(f.retired()).toBe(true);
});
