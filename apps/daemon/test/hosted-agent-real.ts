/** Disposable Linux fixture: CLOWDY_HOSTED_BROWSER=/absolute/chromium bun test/hosted-agent-real.ts */
import assert from 'node:assert/strict';

import { LOCAL_OWNER_ACTOR } from '../src/actor';
import { BrowserBroker } from '../src/browser/broker';
import { HostedBrowser } from '../src/browser/hosted';
import { HostedAgent } from '../src/browser/hosted-agent';
import { BrowserRepl } from '../src/browser/repl';

const executable = process.env.CLOWDY_HOSTED_BROWSER;
if (process.platform !== 'linux' || !executable) throw new Error('Disposable Linux Chromium executable required');
let edited = '';
const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => {
        const address = new URL(request.url);
        if (address.pathname === '/value') {
            edited = address.searchParams.get('v') ?? '';
            return new Response('ok');
        }
        return new Response(
            `<title>Hosted grant fixture</title><h1>Granted page</h1><button style="position:absolute;left:20px;top:100px;width:160px;height:40px" onclick="this.textContent='Clicked';document.querySelector('input').focus()">Fixture action</button>
            <input aria-label="Editor" autofocus oninput="fetch('/value?v='+encodeURIComponent(this.value))">`,
            {
                headers: { 'content-type': 'text/html' },
            }
        );
    },
});
const url = `http://127.0.0.1:${server.port}/`;
const signal = () => new AbortController().signal;
const hosted = new HostedBrowser(executable);
const broker = new BrowserBroker();
const owner = { runId: 'fixture-run', chatId: 'fixture-space' };
const original = HostedAgent.prototype.screenshot;
try {
    await hosted.request(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        { action: 'open', sessionId: '00000000-0000-4000-8000-000000000020', url },
        signal()
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
        const frame = await hosted.request(
            LOCAL_OWNER_ACTOR,
            owner.chatId,
            { action: 'frame', sessionId: '00000000-0000-4000-8000-000000000020' },
            signal()
        );
        if (frame.frame?.url === url) break;
        if (Date.now() >= deadline) throw new Error('Hosted fixture navigation did not settle');
        await Bun.sleep(50);
    }
    const grant = await hosted.attachAgent(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        '00000000-0000-4000-8000-000000000020',
        broker,
        owner,
        signal()
    );
    const repl = new BrowserRepl(broker, owner, async origin => origin === new URL(url).origin);
    assert.match(JSON.stringify(await repl.execute('return await tab.getAXState()', signal())), /Fixture action/);
    const viewer = new AbortController();
    await hosted.subscribe(LOCAL_OWNER_ACTOR, owner.chatId, '00000000-0000-4000-8000-000000000020', viewer.signal);
    viewer.abort();
    assert.match(
        JSON.stringify(await repl.execute('return await tab.getAXState({full:true})', signal())),
        /Fixture action/
    );
    await repl.execute(
        'await tab.getAXState({full:true}); await tab.typeText(null,"Hi 世界🙂"); await tab.pressKey(null,"Backspace"); await tab.typeText(null,"!")',
        signal()
    );
    assert.match(JSON.stringify(await repl.execute('return await tab.getAXState({full:true})', signal())), /Hi 世界!/);
    const screenshot = await repl.execute('await tab.getAXState(); return await tab.screenshot()', signal());
    assert.ok(screenshot.image || screenshot.images?.length, 'Explicit approved screenshot must return pixels');
    if (process.env.CLOWDY_SCREENSHOT_EVIDENCE) {
        const image = screenshot.image ?? screenshot.images![0]!;
        await Bun.write(process.env.CLOWDY_SCREENSHOT_EVIDENCE, Buffer.from(image.data, 'base64'));
    }
    const clicked = await repl.execute(
        'await tab.getAXState(); await tab.click([50,120]); return await tab.getAXState({full:true})',
        signal()
    );
    assert.match(JSON.stringify(clicked), /Clicked/);
    let release!: () => void;
    let started!: () => void;
    const reached = new Promise<void>(resolve => {
        started = resolve;
    });
    HostedAgent.prototype.screenshot = async function (...args) {
        const result = await original.apply(this, args);
        started();
        await new Promise<void>(resolve => {
            release = resolve;
        });
        return result;
    };
    const pending = repl.execute('await tab.getAXState(); return await tab.screenshot()', signal());
    const outcome = pending.then(
        () => undefined,
        error => error as Error
    );
    await reached;
    await hosted.request(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        { action: 'open', sessionId: '00000000-0000-4000-8000-000000000020', url },
        signal()
    );
    release();
    assert.ok(await outcome, 'Takeover must reject the held screenshot');
    assert.equal(broker.valid(owner, grant.leaseId), false);
    const manualViewer = new AbortController();
    const manual = await hosted.subscribe(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        '00000000-0000-4000-8000-000000000020',
        manualViewer.signal
    );
    const painted = await manual.next();
    assert.equal(painted.done, false);
    if (painted.done) throw new Error('No manual frame');
    await assert.rejects(
        manual.control(
            { action: 'type', sessionId: '00000000-0000-4000-8000-000000000020', text: 'blocked' },
            painted.value.revision + 1
        )
    );
    await manual.control(
        { action: 'type', sessionId: '00000000-0000-4000-8000-000000000020', text: 'Manual 世界🙂' },
        painted.value.revision
    );
    await manual.control(
        { action: 'key', sessionId: '00000000-0000-4000-8000-000000000020', key: 'Backspace' },
        painted.value.revision
    );
    const editDeadline = Date.now() + 5000;
    while (edited !== 'Manual 世界' && Date.now() < editDeadline) await Bun.sleep(20);
    assert.equal(edited, 'Manual 世界');
    manualViewer.abort();
    HostedAgent.prototype.screenshot = original;
    const deniedOwner = { ...owner, runId: 'denied-run' };
    const deniedGrant = await hosted.attachAgent(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        '00000000-0000-4000-8000-000000000020',
        broker,
        deniedOwner,
        signal()
    );
    let deniedCaptures = 0;
    HostedAgent.prototype.screenshot = async function (...args) {
        deniedCaptures++;
        return original.apply(this, args);
    };
    const denied = new BrowserRepl(broker, deniedOwner, async () => false);
    await assert.rejects(denied.execute('return await tab.screenshot()', signal()));
    assert.equal(deniedCaptures, 0, 'Denied origin must not reach capture');
    deniedGrant.release();
    HostedAgent.prototype.screenshot = original;
    const clickOwner = { ...owner, runId: 'held-click-run' };
    const clickGrant = await hosted.attachAgent(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        '00000000-0000-4000-8000-000000000020',
        broker,
        clickOwner,
        signal()
    );
    const clickRepl = new BrowserRepl(broker, clickOwner, async () => true);
    const originalClick = HostedAgent.prototype.click;
    const pointer: string[] = [];
    let pressReady!: () => void;
    let pressRelease!: () => void;
    const pressing = new Promise<void>(resolve => {
        pressReady = resolve;
    });
    HostedAgent.prototype.click = async function (...args) {
        const pipe = (
            this as unknown as {
                host: { pipe: { send: (method: string, params?: object, session?: string) => Promise<any> } };
            }
        ).host.pipe;
        const send = pipe.send;
        pipe.send = async function (method, params, session) {
            const result = await send.call(this, method, params, session);
            if (method === 'Input.dispatchMouseEvent') {
                const type = (params as { type: string }).type;
                pointer.push(type);
                if (type === 'mousePressed') {
                    pressReady();
                    await new Promise<void>(resolve => {
                        pressRelease = resolve;
                    });
                }
            }
            return result;
        };
        try {
            return await originalClick.apply(this, args);
        } finally {
            pipe.send = send;
        }
    };
    try {
        const press = clickRepl.execute('await tab.getAXState(); await tab.click([50,120])', signal());
        const pressOutcome = press.then(
            () => undefined,
            error => error as Error
        );
        await pressing;
        await hosted.request(
            LOCAL_OWNER_ACTOR,
            owner.chatId,
            { action: 'open', sessionId: '00000000-0000-4000-8000-000000000020', url },
            signal()
        );
        pressRelease();
        assert.ok(await pressOutcome, 'Held press must fail after takeover');
        assert.ok(pointer.indexOf('mouseReleased') > pointer.indexOf('mousePressed'));
        assert.equal(broker.valid(clickOwner, clickGrant.leaseId), false);
    } finally {
        HostedAgent.prototype.click = originalClick;
    }

    console.log(
        'PASS hosted tab → explicit grant → BrowserRepl observation, detached viewer, held-screenshot takeover + explicit approval/denial, agent Unicode/editing, manual stream keyboard, CSS coordinate click + held-press takeover'
    );
} finally {
    HostedAgent.prototype.screenshot = original;
    broker.stop();
    await hosted.stop();
    server.stop(true);
}
