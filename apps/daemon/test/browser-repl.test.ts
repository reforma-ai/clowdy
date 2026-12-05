import { expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { BrowserRepl } from '../src/browser/repl';

import type { BrowserRequest } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';

const owner = { runId: 'run-1', chatId: 'chat-1' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
function setup(silentActions = false) {
    const broker = new BrowserBroker();
    const messages: BrowserRequest[] = [];
    const connection: BrowserConnection = {
        send(message) {
            messages.push(message);
            if (message.type !== 'action') return;
            queueMicrotask(() =>
                broker.reply(connection, message.leaseId, message.actionId, {
                    url: 'https://example.test/',
                    title: 'Example',
                    generation: 1,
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
    return { broker, connection, messages, repl: new BrowserRepl(broker, owner) };
}
const signal = () => new AbortController().signal;

test('a script opens, acts and receives a diff; the manual is sent once', async () => {
    const { repl, messages } = setup();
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
        actions: messages.filter(m => m.type === 'action').map(m => m.action.type),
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
    const { repl, messages } = setup();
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
    expect(messages.filter(m => m.type === 'action').map(m => m.action.type)).toEqual([
        'open',
        'click',
        'find',
        'observe',
    ]);
});

test('options cannot turn another method into a screenshot', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.find({type:"screenshot"});',
        signal()
    );
    expect({ image: result.image, actions: messages.filter(m => m.type === 'action').map(m => m.action.type) }).toEqual(
        { image: undefined, actions: ['open', 'find', 'observe'] }
    );
});

test('the manual accompanies an initial failure only once', async () => {
    const { repl } = setup();
    await expect(repl.execute('throw new Error("oops")', signal())).rejects.toThrow('Browser JavaScript:');
    const result = await repl.execute('return "ready"', signal());
    expect(result.text).toBe('ready');
});

test('handoff ends the script before it can perform another action', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.requestUserTakeover("authentication"); await tab.click(2);',
        signal()
    );
    expect({
        text: result.text.includes('handoff'),
        actions: messages.filter(m => m.type === 'action').map(m => m.action.type),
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
    expect({
        length: result.text.length,
        notice: result.text.includes('Output truncated'),
        valid: !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result.text),
    }).toEqual({ length: 24000, notice: true, valid: true });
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
            if (message.action.type === 'click') attemptedClick = true;
            if (message.action.type === 'open' || (message.action.type === 'observe' && initialObserve)) {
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
    const repl = new BrowserRepl(broker, owner);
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
    expect(messages.filter(m => m.type === 'action').map(m => m.action)).toEqual([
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
    const repl = new BrowserRepl(broker, owner);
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
    const repl = new BrowserRepl(broker, owner);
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
