import { expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { BrowserBroker } from './broker';

import type { BrowserActionRequest, BrowserRequest } from '@clowdy/protocol';

const owner = { runId: 'run', chatId: 'project' };
const hello = { type: 'hello' as const, version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] };
const signal = () => new AbortController().signal;
function fixture() {
    const broker = new BrowserBroker();
    const local: BrowserRequest[] = [];
    const remote: BrowserRequest[] = [];
    const native = {
        send: (m: BrowserRequest) => {
            local.push(m);
        },
        close() {},
    };
    const connection = {
        send: (m: BrowserRequest) => {
            remote.push(m);
        },
        close() {},
    };
    broker.connect(native);
    broker.hello(native, hello);
    const lifetime = new AbortController();
    let released = 0;
    let endedBeforeRelease = false;
    broker.selectScopedController(owner, {
        connection,
        hello,
        projectId: 'project',
        place: { folderId: 'folder' },
        lifetime: lifetime.signal,
        assertCurrent() {},
        bindLease: () => ({
            assertResult() {},
            release: () => {
                endedBeforeRelease = remote.at(-1)?.type === 'end';
                released++;
            },
        }),
    });
    const reply = (tabId: string | undefined = 'exact-tab') => {
        const request = remote.findLast(message => message.type === 'action') as BrowserActionRequest;
        broker.reply(connection, request.leaseId, request.actionId, {
            url: 'https://example.test/',
            title: 'Page',
            generation: 1,
            tabId,
        });
    };
    return {
        broker,
        local,
        remote,
        native,
        connection,
        lifetime,
        reply,
        released: () => released,
        endedBeforeRelease: () => endedBeforeRelease,
    };
}

test.each([false, true])(
    'ordinary scoped open preserves staged approval and explicit attach %s',
    async attachSelected => {
        const f = fixture();
        try {
            const pending = f.broker.open(owner, 'https://example.test/', signal(), { attachSelected });
            expect(f.local).toHaveLength(0);
            expect((f.remote.at(-1) as BrowserActionRequest).action).toMatchObject({ type: 'open', attachSelected });
            f.reply();
            const result = await pending;
            expect(result.result.tabId).toBe('exact-tab');
            expect(f.broker.publishApproved(owner, result.leaseId, result.actionId)).toBe(true);
        } finally {
            f.broker.stop();
        }
    }
);

test('loss before first action refuses local and hosted fallback', async () => {
    const f = fixture();
    try {
        f.broker.disconnect(f.connection);
        await expect(f.broker.open(owner, 'https://example.test/', signal())).rejects.toThrow('unavailable');
        await expect(
            f.broker.openAttached(owner, 'project', 'https://example.test/', signal(), f.native, hello)
        ).rejects.toThrow();
        expect(f.local).toHaveLength(0);
        expect(f.remote).toHaveLength(0);
    } finally {
        f.broker.stop();
    }
});

test('revocation rejects pending and late reply, leaving a tombstone and original cleanup', async () => {
    const f = fixture();
    try {
        const pending = f.broker.open(owner, 'https://example.test/', signal());
        f.lifetime.abort();
        await expect(pending).rejects.toThrow();
        f.reply();
        expect(f.released()).toBe(1);
        expect(f.endedBeforeRelease()).toBe(true);
        const old = f.remote.findLast(message => message.type === 'action') as BrowserActionRequest;
        expect(f.broker.publishApproved(owner, old.leaseId, old.actionId)).toBe(false);
        await expect(f.broker.open(owner, 'https://example.test/', signal())).rejects.toThrow();
        expect(f.local).toHaveLength(0);
    } finally {
        f.broker.stop();
    }
});

test.each(['foreign-tab', undefined])('rejects changed or missing scoped tab %s', async tab => {
    const f = fixture();
    try {
        const pending = f.broker.open(owner, 'https://example.test/', signal());
        f.reply();
        const opening = await pending;
        f.broker.publishApproved(owner, opening.leaseId, opening.actionId);
        const action = f.broker.action(owner, opening.leaseId, { type: 'observe' }, signal());
        const request = f.remote.at(-1) as BrowserActionRequest;
        f.broker.reply(f.connection, request.leaseId, request.actionId, {
            url: 'https://example.test/',
            title: 'Page',
            generation: 1,
            tabId: tab,
        });
        await expect(action).rejects.toThrow('tab changed');
        expect(f.released()).toBe(1);
    } finally {
        f.broker.stop();
    }
});

test('scoped computer and tab inventory never dispatch to the singleton', async () => {
    const f = fixture();
    try {
        await expect(f.broker.native(owner, 'browser_tabs', '{}', signal())).rejects.toThrow();
        await expect(f.broker.tabs(owner, signal())).rejects.toThrow();
        await expect(f.broker.closeTab(owner, 'tab', signal())).rejects.toThrow();
        await expect(f.broker.markBlankTab(owner, 'tab', 'handoff', signal())).rejects.toThrow();
        expect(f.local).toHaveLength(0);
    } finally {
        f.broker.stop();
    }
});

test('refuses native role reuse and permits fresh selection only after trusted closeRun', async () => {
    const f = fixture();
    const select = () =>
        f.broker.selectScopedController(owner, {
            connection: f.connection,
            hello,
            projectId: 'project',
            place: { folderId: 'folder' },
            lifetime: signal(),
            assertCurrent() {},
            bindLease: () => ({ assertResult() {} }),
        });
    try {
        expect(() => f.broker.connect(f.connection)).toThrow();
        f.broker.disconnect(f.connection);
        expect(select).toThrow();
        f.broker.closeRun(owner.runId);
        expect(select).not.toThrow();
    } finally {
        f.broker.stop();
    }
});

test('already-dead selected authority pins refusal before first action', async () => {
    const broker = new BrowserBroker();
    const messages: BrowserRequest[] = [];
    const local = {
        send: (message: BrowserRequest) => {
            messages.push(message);
        },
        close() {},
    };
    broker.connect(local);
    broker.hello(local, hello);
    const connection = { send() {}, close() {} };
    const dead = new AbortController();
    dead.abort();
    try {
        expect(() =>
            broker.selectScopedController(owner, {
                connection,
                hello,
                projectId: 'project',
                place: { folderId: 'folder' },
                lifetime: dead.signal,
                assertCurrent() {},
                bindLease: () => ({ assertResult() {} }),
            })
        ).toThrow();
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow();
        expect(messages).toHaveLength(0);
    } finally {
        broker.stop();
    }
});

test('unselected local and hosted owners keep their ordinary paths', async () => {
    const f = fixture();
    try {
        const other = { runId: 'other', chatId: 'project' };
        const pending = f.broker.open(other, 'https://example.test/', signal());
        const request = f.local.at(-1) as BrowserActionRequest;
        f.broker.reply(f.native, request.leaseId, request.actionId, {
            url: 'https://example.test/',
            title: 'Local',
            generation: 1,
        });
        expect((await pending).result.title).toBe('Local');
        const hostedMessages: BrowserRequest[] = [];
        const hosted = {
            send: (m: BrowserRequest) => {
                hostedMessages.push(m);
            },
            close() {},
        };
        const hostedOpening = f.broker.openAttached(
            { runId: 'hosted', chatId: 'project' },
            'project',
            'https://example.test/',
            signal(),
            hosted,
            hello
        );
        const hr = hostedMessages.at(-1) as BrowserActionRequest;
        f.broker.reply(hosted, hr.leaseId, hr.actionId, {
            url: 'https://example.test/',
            title: 'Hosted',
            generation: 1,
        });
        expect((await hostedOpening).result.title).toBe('Hosted');
    } finally {
        f.broker.stop();
    }
});

test('scoped and hosted connections cannot cross-register for another owner', async () => {
    const f = fixture();
    try {
        await expect(
            f.broker.openAttached(
                { runId: 'other', chatId: 'project' },
                'project',
                'https://example.test/',
                signal(),
                f.connection,
                hello
            )
        ).rejects.toThrow('hosted attachment');
        expect(f.remote).toHaveLength(0);
        const messages: BrowserRequest[] = [];
        const hosted = {
            send: (message: BrowserRequest) => {
                messages.push(message);
            },
            close() {},
        };
        const pending = f.broker.openAttached(
            { runId: 'hosted', chatId: 'project' },
            'project',
            'https://example.test/',
            signal(),
            hosted,
            hello
        );
        const request = messages.at(-1) as BrowserActionRequest;
        f.broker.reply(hosted, request.leaseId, request.actionId, {
            url: 'https://example.test/',
            title: 'Hosted',
            generation: 1,
        });
        await pending;
        expect(() =>
            f.broker.selectScopedController(
                { runId: 'new', chatId: 'project' },
                {
                    connection: hosted,
                    hello,
                    projectId: 'project',
                    place: { folderId: 'folder' },
                    lifetime: signal(),
                    assertCurrent() {},
                    bindLease: () => ({ assertResult() {} }),
                }
            )
        ).toThrow('own connection');
    } finally {
        f.broker.stop();
    }
});

test('synchronous revocation during binding sends end before cleanup without an action', async () => {
    const broker = new BrowserBroker();
    const lifetime = new AbortController();
    const trace: string[] = [];
    const connection = {
        send: (message: BrowserRequest) => {
            trace.push(message.type);
        },
        close() {},
    };
    try {
        broker.selectScopedController(owner, {
            connection,
            hello,
            projectId: 'project',
            place: { folderId: 'folder' },
            lifetime: lifetime.signal,
            assertCurrent() {},
            bindLease: () => {
                lifetime.abort();
                return {
                    assertResult() {},
                    release: () => {
                        trace.push('release');
                    },
                };
            },
        });
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow('unavailable');
        expect(trace).toEqual(['end', 'release']);
    } finally {
        broker.stop();
    }
});

test('validator failure cannot expose unapproved page content or publish its result', async () => {
    const broker = new BrowserBroker();
    const messages: BrowserRequest[] = [];
    const connection = {
        send: (message: BrowserRequest) => {
            messages.push(message);
        },
        close() {},
    };
    try {
        broker.selectScopedController(owner, {
            connection,
            hello,
            projectId: 'project',
            place: { folderId: 'folder' },
            lifetime: signal(),
            assertCurrent() {},
            bindLease: () => ({
                assertResult: result => {
                    throw new Error(result.text ?? result.url);
                },
            }),
        });
        const pending = broker.open(owner, 'https://example.test/', signal());
        const request = messages.at(-1) as BrowserActionRequest;
        broker.reply(connection, request.leaseId, request.actionId, {
            url: 'https://example.test/private',
            title: 'Page',
            generation: 1,
            tabId: 'tab',
            text: 'UNAPPROVED_SECRET',
        });
        let failure = '';
        try {
            await pending;
        } catch (error) {
            failure = (error as Error).message;
        }
        expect(failure).toBe('Browser controller result is unavailable');
        expect(failure).not.toContain('UNAPPROVED_SECRET');
        expect(broker.publishApproved(owner, request.leaseId, request.actionId)).toBe(false);
    } finally {
        broker.stop();
    }
});
