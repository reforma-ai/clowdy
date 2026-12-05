import { afterEach, expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { BrowserRepl } from '../src/browser/repl';

import type { BrowserRequest } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';

const owner = { runId: 'run-1', chatId: 'chat-1' };
const brokers: BrowserBroker[] = [];
afterEach(async () => {
    for (const broker of brokers.splice(0)) broker.stop();
    await Promise.resolve();
});
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
function setup(silentActions = false, approved = true, selectedFile = false) {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const messages: BrowserRequest[] = [];
    let contextLocal = selectedFile;
    let generation = 1;
    const connection: BrowserConnection = {
        send(message) {
            messages.push(message);
            if (message.type !== 'action') return;
            if (message.action.type === 'context') {
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        generation: '00000000-0000-4000-8000-000000000001',
                        top: contextLocal
                            ? { kind: 'local-file', generation: '00000000-0000-4000-8000-000000000002' }
                            : {
                                  kind: 'site',
                                  origin: 'https://example.test',
                                  generation: '00000000-0000-4000-8000-000000000002',
                              },
                        frames: [],
                        complete: false,
                    })
                );
                return;
            }
            queueMicrotask(() =>
                broker.reply(connection, message.leaseId, message.actionId, {
                    url: selectedFile ? 'file:///example.html' : 'https://example.test/',
                    title: 'Example',
                    generation,
                    ...(message.action.type === 'observe'
                        ? { text: '+ 2 button "Done"' }
                        : silentActions
                          ? {}
                          : { text: message.action.type }),
                    ...(message.action.type === 'screenshot' ? { image: { mimeType: 'image/png', data: png } } : {}),
                    uiImage: { mimeType: 'image/png', data: png },
                })
            );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    return {
        broker,
        connection,
        messages,
        repl: new BrowserRepl(broker, owner, async () => approved),
        setContextLocal: (value: boolean) => {
            contextLocal = value;
        },
        setGeneration: (value: number) => {
            generation = value;
        },
    };
}
const signal = () => new AbortController().signal;
const browserActions = (messages: BrowserRequest[]) =>
    messages.flatMap(m => (m.type === 'action' && m.action.type !== 'context' ? [m.action] : []));

test('computer bindings survive another run in the same chat and stay isolated from another chat', async () => {
    const { broker, repl } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' });
    const other = new BrowserRepl(broker, { runId: 'run-3', chatId: 'chat-2' });
    await repl.execute('let answer = await Promise.resolve(41)', signal(), 'First', true);
    expect((await later.execute('answer + 1', signal(), 'Second', true)).text).toContain('42');
    await expect(other.execute('answer', signal(), 'Other', true)).rejects.toThrow();
});

test('a retained tab uses the current run to open a page', async () => {
    const { broker, repl, messages } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    await repl.execute('let page = await cua.getTab()', signal(), 'First', true);
    await later.execute('await page.goto("https://example.test/")', signal(), 'Second', true);
    const request = messages.find(message => message.type === 'action' && message.action.type === 'open');
    expect(request).toMatchObject({ type: 'action', runId: 'run-2', chatId: 'chat-1' });
});

test('a retained tab resumes its previous page and can observe with the browser alpha approval', async () => {
    const { broker, repl, messages } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    await repl.execute(
        'let saved = await cua.getTab(); await saved.goto("https://example.test/")',
        signal(),
        'First',
        true
    );
    broker.closeRun('run-1');
    expect((await later.execute('await saved.getAXState()', signal(), 'Second', true)).text).toContain('button');
    const opens = messages.filter(message => message.type === 'action' && message.action.type === 'open');
    expect(opens).toHaveLength(2);
    expect(opens[1]).toMatchObject({ runId: 'run-2', action: { type: 'open', resume: true } });
});

test('computer navigation still respects site approval denial', async () => {
    const { repl, messages } = setup(false, false);
    await expect(repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true)).rejects.toThrow(
        'Site access was denied'
    );
    expect(browserActions(messages)).toHaveLength(0);
});

test('resuming a saved page still checks site approval before observation', async () => {
    const { broker, repl, messages } = setup();
    await repl.execute(
        'let saved = await cua.getTab(); await saved.goto("https://example.test/")',
        signal(),
        'Open',
        true
    );
    broker.closeRun('run-1');
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => false);
    await expect(later.execute('await saved.getAXState()', signal(), 'Resume', true)).rejects.toThrow(
        'Site access was denied'
    );
    expect(
        messages.some(
            message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'observe'
        )
    ).toBe(false);
});

test('a resumed local file is revalidated against its selected identity', async () => {
    const { broker, repl, messages } = setup(false, true, true);
    await repl.execute('let saved = await cua.getTab(); await saved.attachSelected()', signal(), 'Attach', true);
    broker.closeRun('run-1');
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    expect((await later.execute('await saved.getAXState()', signal(), 'Resume', true)).text).toContain('button');
    expect(
        messages.some(
            message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'context'
        )
    ).toBe(true);
});

test.each(['different generation', 'unverified desktop identity'])(
    'a resumed selected file refuses %s',
    async change => {
        const { broker, repl, messages, setContextLocal, setGeneration } = setup(false, true, true);
        await repl.execute('let saved = await cua.getTab(); await saved.attachSelected()', signal(), 'Attach', true);
        broker.closeRun('run-1');
        if (change === 'different generation') setGeneration(2);
        else setContextLocal(false);
        const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
        await expect(later.execute('await saved.getAXState()', signal(), 'Resume', true)).rejects.toThrow();
        expect(
            messages.some(
                message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'observe'
            )
        ).toBe(false);
    }
);

test('idle expiry releases bindings without ending a page or interrupting an active call', async () => {
    const { broker, messages } = setup();
    const repl = new BrowserRepl(broker, owner, async () => true, 40);
    await repl.execute('let saved = 42; await tab.goto("https://example.test/")', signal(), 'Open', true);
    await repl.execute('await tab.wait(80); saved', signal(), 'Wait', true);
    expect((await repl.execute('saved', signal(), 'Still active', true)).text).toContain('42');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect((await repl.execute('typeof saved', signal(), 'Expired', true)).text).toContain('undefined');
    expect(messages.some(message => message.type === 'end')).toBe(false);
});

test('the session cap refuses new chats without evicting an existing session', async () => {
    const { broker } = setup();
    const first = new BrowserRepl(broker, { runId: 'run-1', chatId: 'one' }, async () => true, 10000, 1);
    const second = new BrowserRepl(broker, { runId: 'run-2', chatId: 'two' }, async () => true, 10000, 1);
    await first.execute('let old = 42', signal(), 'First', true);
    await expect(second.execute('let newer = 7', signal(), 'Second', true)).rejects.toThrow(
        'Too many computer sessions'
    );
    expect((await first.execute('old', signal(), 'Still retained', true)).text).toContain('42');
    const running = first.execute('await tab.wait(80)', signal(), 'Running', true);
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(second.execute('1', signal(), 'Concurrent', true)).rejects.toThrow('Too many computer sessions');
    await running;
});

test('stopping the broker interrupts a computer wait without a browser lease', async () => {
    const { broker, repl } = setup();
    const pending = repl.execute('await tab.wait(10000)', signal(), 'Wait', true);
    await new Promise(resolve => setTimeout(resolve, 40));
    broker.stop();
    await expect(pending).rejects.toThrow('Computer daemon stopped');
});

test('a failed computer call discards its context and the next call can start again', async () => {
    const { repl } = setup();
    await repl.execute('let saved = 9', signal(), 'First', true);
    await expect(repl.execute('throw new Error("failed")', signal(), 'Fail', true)).rejects.toThrow();
    await expect(repl.execute('saved', signal(), 'After failure', true)).rejects.toThrow();
    expect((await repl.execute('21 * 2', signal(), 'New session', true)).text).toContain('42');
});

test('native app discovery and actions use the current chat desktop connection', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: { name: string; args: unknown }[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push({ name: message.name, args: JSON.parse(message.arguments) });
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({
                        content: [{ type: 'text', text: message.name === 'get_app_state' ? '[e3] Button' : 'done' }],
                        isError: false,
                    })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const output = await repl.execute(
        'let app = await cua.getApp("Fixture"); await app.getState(); await app.click("e3")',
        signal(),
        'Act',
        true
    );
    expect({ output: output.text.includes('done'), calls }).toEqual({
        output: true,
        calls: [
            { name: 'get_app_state', args: { app: 'Fixture' } },
            { name: 'click', args: { element_id: 'e3' } },
        ],
    });
});

test('native app access refuses a non-index window before contacting the desktop', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const messages: string[] = [];
    broker.connect({ send: message => messages.push(message.type), close() {} });
    const repl = new BrowserRepl(broker, owner);
    await expect(
        repl.execute(
            'let app = await cua.getApp("Finder"); await app.getState({window:"agent"})',
            signal(),
            'Read',
            true
        )
    ).rejects.toThrow();
    expect(messages).toEqual([]);
});

test('cancelling a native call sends cancellation and permits a new session', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const messages: string[] = [];
    broker.connect({ send: message => messages.push(message.type), close() {} });
    const repl = new BrowserRepl(broker, owner);
    const controller = new AbortController();
    const call = repl.execute('await cua.listApps()', controller.signal, 'Read', true);
    while (!messages.includes('native-computer')) await new Promise(resolve => setTimeout(resolve, 1));
    controller.abort();
    await expect(call).rejects.toThrow();
    expect(messages).toContain('native-computer-cancel');
    expect((await repl.execute('6 * 7', signal(), 'Retry', true)).text).toContain('42');
});

test('a script opens, acts and receives a diff; the manual is sent once', async () => {
    const { repl, messages } = setup(false, true);
    const first = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.click(2); log("clicked");',
        signal()
    );
    const second = await repl.execute('return await tab.getAXState()', signal());
    expect({
        manual: first.text.includes('Browser JavaScript:'),
        secondManual: second.text.includes('Browser JavaScript:'),
        diff: first.text.includes('+ 2 button "Done"'),
        images: [first.image, second.image],
        actions: messages
            .filter(m => m.type === 'action' && m.action.type !== 'context')
            .map(m => m.type === 'action' && m.action.type),
    }).toEqual({
        manual: true,
        secondManual: false,
        diff: true,
        images: [undefined, undefined],
        actions: ['open', 'click', 'observe', 'observe'],
    });
});

test('navigation and actions return useful outcomes when the desktop supplies only metadata', async () => {
    const { repl } = setup(true);
    const navigation = await repl.execute('return await tab.goto("https://example.test/")', signal());
    const action = await repl.execute('return await tab.click(2)', signal());
    expect(navigation.text).toContain('Page: Example\nURL: https://example.test/\nGeneration: 1');
    expect(action.text).toContain('click sent');
});

test('the user selected page can be attached without granting file navigation', async () => {
    const { repl, messages } = setup(false, true, true);
    await repl.execute('await tab.attachSelected();', signal());
    await expect(repl.execute('await tab.goto("file:///etc/passwd")', signal())).rejects.toThrow();
    const actions = messages.filter(m => m.type === 'action').map(m => m.action);
    expect(actions[0]).toMatchObject({ type: 'open', attachSelected: true });
    expect(actions.some(a => a.type === 'navigate')).toBe(false);
});

test('the requested screenshot is the only image returned to the model', async () => {
    const { repl } = setup();
    const result = await repl.execute('await tab.goto("https://example.test/"); await tab.screenshot();', signal());
    expect(result.image).toEqual({ mimeType: 'image/png', data: png });
});

test('the sandbox rejects dynamic code and stops runaway scripts without losing the lease', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/");', signal());
    await expect(repl.execute('while (true) {}', signal())).rejects.toThrow();
    await expect(repl.execute('return await tab.getAXState()', signal())).resolves.toMatchObject({
        text: '+ 2 button "Done"',
    });
    await expect(repl.execute('return Function("return 1")()', signal())).rejects.toThrow();
});

test('find after a click does not replace a fresh observation', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'await tab.goto("https://example.test/"); await tab.click(2); await tab.find({role:"button"});',
        signal()
    );
    expect(browserActions(messages).map(action => action.type)).toEqual(['open', 'click', 'find', 'observe']);
});

test('options cannot turn another method into a screenshot', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.find({type:"screenshot"});',
        signal()
    );
    expect({ image: result.image, actions: browserActions(messages).map(action => action.type) }).toEqual({
        image: undefined,
        actions: ['open', 'find', 'observe'],
    });
});

test('the manual accompanies an initial failure only once', async () => {
    const { repl } = setup();
    await expect(repl.execute('throw new Error("oops")', signal())).rejects.toThrow('Browser JavaScript:');
    const result = await repl.execute('return "ready"', signal());
    expect(result.text).toBe('ready');
});

test('a first denied site includes the guide and the denial, without repeating the guide', async () => {
    const { repl } = setup(false, false);
    const error = await repl.execute('await tab.goto("https://example.test/")', signal()).then(
        () => '',
        reason => String(reason)
    );
    const next = await repl.execute('return "ready"', signal());
    expect(error).toContain('Site access was denied');
    expect(error).toContain('Browser JavaScript:');
    expect(next.text).toBe('ready');
});

test('the guide examples execute in separate calls with a shared page', async () => {
    const { repl, messages } = setup(false, true);
    const first = await repl.execute(
        'await tab.goto("https://example.test/"); return await tab.getAXState();',
        signal()
    );
    const next = await repl.execute('await tab.click(2); return await tab.getAXState();', signal());
    expect(first.text).toContain('+ 2 button "Done"');
    expect(next.text).toBe('+ 2 button "Done"');
    expect(
        messages
            .filter(m => m.type === 'action' && m.action.type !== 'context')
            .map(m => m.type === 'action' && m.action.type)
    ).toEqual(['open', 'observe', 'click', 'observe']);
});

test('a large first result preserves the guide and useful output within the limit', async () => {
    const { repl } = setup();
    const result = await repl.execute('return "result:" + "x".repeat(30000)', signal());
    expect(result.text.length).toBeLessThanOrEqual(24000);
    expect(result.text).toContain('Browser JavaScript:');
    expect(result.text).toContain('result:');
    expect(result.text).toContain('Output truncated');
});

test('handoff ends the script before it can perform another action', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.requestUserTakeover("authentication"); await tab.click(2);',
        signal()
    );
    expect({
        text: result.text.includes('handoff'),
        actions: browserActions(messages).map(action => action.type),
    }).toEqual({ text: true, actions: ['open', 'handoff'] });
});

test('the sandbox allocation limit leaves the tab usable', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(
        repl.execute('const a = []; while (true) a.push(new ArrayBuffer(1024 * 1024))', signal())
    ).rejects.toThrow();
    expect((await repl.execute('return await tab.getAXState()', signal())).text).toBe('+ 2 button "Done"');
});

test('the action limit stops a script that catches errors', async () => {
    const { repl, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(
        repl.execute('for (let i = 0; i < 210; i++) { try { await tab.find({}); } catch (e) {} }', signal())
    ).rejects.toThrow('200 actions');
    expect(messages.filter(m => m.type === 'action' && m.action.type === 'find')).toHaveLength(200);
});

test('output is bounded without splitting a character', async () => {
    const { repl } = setup();
    const result = await repl.execute('return "😀".repeat(20000)', signal());
    expect(result.text.length).toBeGreaterThanOrEqual(23999);
    expect(result.text.length).toBeLessThanOrEqual(24000);
    expect(result.text).toContain('Output truncated');
    expect(result.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('Stop interrupts a pending action even when the script catches it', async () => {
    const broker = new BrowserBroker();
    let pending: Extract<BrowserRequest, { type: 'action' }> | undefined;
    let attemptedClick = false;
    let initialObserve = true;
    let signalRequest: () => void = () => {};
    const received = new Promise<void>(resolve => {
        signalRequest = resolve;
    });
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            if (message.action.type === 'context') {
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        generation: '00000000-0000-4000-8000-000000000001',
                        top: {
                            kind: 'site',
                            origin: 'https://example.test',
                            generation: '00000000-0000-4000-8000-000000000002',
                        },
                        frames: [],
                        complete: false,
                    })
                );
                return;
            }
            if (message.action.type === 'click') attemptedClick = true;
            if (
                message.action.type === 'open' ||
                message.action.type === 'screenshot' ||
                (message.action.type === 'observe' && initialObserve)
            ) {
                if (message.action.type === 'observe') initialObserve = false;
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        url: 'https://example.test/',
                        title: 'Example',
                        generation: 1,
                    })
                );
            } else {
                pending = message;
                signalRequest();
            }
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const running = repl.execute('try { await tab.getAXState(); } catch (e) {} await tab.click(1)', signal());
    await received;
    broker.state(connection, pending!.leaseId, 'paused');
    await expect(running).rejects.toThrow();
    expect(attemptedClick).toBe(false);
});

test('an error after an action includes the fresh diff', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(repl.execute('await tab.click(2); throw Error("failure")', signal())).rejects.toThrow(
        '+ 2 button "Done"'
    );
});

test('concurrent script actions run in order', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'await tab.goto("https://example.test/"); await Promise.all([tab.click(1), tab.click(2)]);',
        signal()
    );
    expect(browserActions(messages)).toEqual([
        { type: 'open', url: 'https://example.test/' },
        { type: 'click', target: { ref: 1 } },
        { type: 'click', target: { ref: 2 } },
        { type: 'observe' },
    ]);
});

test('handoff output is clipped to the same limit', async () => {
    const { repl } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); log("x".repeat(30000)); await tab.requestUserTakeover("other");',
        signal()
    );
    expect({
        length: result.text.length,
        clipped: result.text.includes('Output truncated'),
        handoff: result.text.includes('handoff'),
    }).toEqual({
        length: 24000,
        clipped: true,
        handoff: true,
    });
});

test('cancellation rejects a pending browser action and ignores its late result', async () => {
    const broker = new BrowserBroker();
    let pending: Extract<BrowserRequest, { type: 'action' }> | undefined;
    let ready: () => void = () => {};
    const received = new Promise<void>(resolve => {
        ready = resolve;
    });
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            pending = message;
            ready();
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    const controller = new AbortController();
    const running = repl.execute('await tab.goto("https://example.test/")', controller.signal);
    await received;
    controller.abort();
    broker.reply(connection, pending!.leaseId, pending!.actionId, {
        url: 'https://example.test/',
        title: 'Example',
        generation: 1,
    });
    await expect(running).rejects.toThrow('cancelled');
    expect(broker.valid(owner, pending!.leaseId)).toBe(false);
});

test('Stop interrupts a timer wait and preserves the paused lease', async () => {
    const { repl, broker, connection, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const opened = messages.find(m => m.type === 'action');
    if (!opened || opened.type !== 'action') throw new Error('Missing open');
    const running = repl.execute('await tab.wait(10000); await tab.click(1)', signal());
    await new Promise(resolve => setTimeout(resolve, 30));
    broker.state(connection, opened.leaseId, 'paused');
    await expect(running).rejects.toThrow();
    expect({
        valid: broker.valid(owner, opened.leaseId),
        clicks: messages.filter(m => m.type === 'action' && m.action.type === 'click').length,
    }).toEqual({ valid: true, clicks: 0 });
});

test('a call cannot run while the lease was already paused', async () => {
    const { repl, broker, connection, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const opened = messages.find(m => m.type === 'action');
    if (!opened || opened.type !== 'action') throw new Error('Missing open');
    broker.state(connection, opened.leaseId, 'paused');
    await expect(repl.execute('await tab.wait(10000); return "finished"', signal())).rejects.toThrow();
});

test('the desktop open refusal reaches the script unchanged', async () => {
    const broker = new BrowserBroker();
    const connection: BrowserConnection = {
        send(message) {
            if (message.type === 'action')
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        undefined,
                        'Browser control is unavailable for remote environments'
                    )
                );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    await expect(repl.execute('await tab.goto("https://example.test/")', signal())).rejects.toThrow(
        'Browser control is unavailable for remote environments'
    );
});

test('the sandbox exposes no host filesystem, process, network or dynamic constructors', async () => {
    const { repl } = setup();
    const result = await repl.execute(
        'return [typeof process, typeof require, typeof fetch, typeof WebSocket]',
        signal()
    );
    expect(JSON.parse(result.text.slice(result.text.lastIndexOf('\n') + 1))).toEqual([
        'undefined',
        'undefined',
        'undefined',
        'undefined',
    ]);
    await expect(repl.execute('return (async function(){}).constructor("return 1")()', signal())).rejects.toThrow();
});
