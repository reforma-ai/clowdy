/** Disposable Linux fixture: CLOWDY_HOSTED_BROWSER=/absolute/chromium bun test/hosted-agent-real.ts */
import assert from 'node:assert/strict';

import { LOCAL_OWNER_ACTOR } from '../src/actor';
import { BrowserBroker } from '../src/browser/broker';
import { HostedBrowser, HostedTab } from '../src/browser/hosted';
import { BrowserRepl } from '../src/browser/repl';

const executable = process.env.CLOWDY_HOSTED_BROWSER;
if (process.platform !== 'linux' || !executable) throw new Error('Disposable Linux Chromium executable required');
const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () =>
        new Response('<title>Hosted grant fixture</title><h1>Granted page</h1><button>Fixture action</button>', {
            headers: { 'content-type': 'text/html' },
        }),
});
const url = `http://127.0.0.1:${server.port}/`;
const signal = () => new AbortController().signal;
const hosted = new HostedBrowser(executable);
const broker = new BrowserBroker();
const owner = { runId: 'fixture-run', chatId: 'fixture-space' };
const original = HostedTab.prototype.agentObservation;
try {
    await hosted.request(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        { action: 'open', sessionId: 'fixture-session', url },
        signal()
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
        const frame = await hosted.request(
            LOCAL_OWNER_ACTOR,
            owner.chatId,
            { action: 'frame', sessionId: 'fixture-session' },
            signal()
        );
        if (frame.frame?.url === url) break;
        if (Date.now() >= deadline) throw new Error('Hosted fixture navigation did not settle');
        await Bun.sleep(50);
    }
    const grant = await hosted.attachAgent(LOCAL_OWNER_ACTOR, owner.chatId, 'fixture-session', broker, owner, signal());
    const repl = new BrowserRepl(broker, owner, async origin => origin === new URL(url).origin);
    assert.match(JSON.stringify(await repl.execute('return await tab.getAXState()', signal())), /Fixture action/);
    const viewer = new AbortController();
    await hosted.subscribe(LOCAL_OWNER_ACTOR, owner.chatId, 'fixture-session', viewer.signal);
    viewer.abort();
    assert.match(
        JSON.stringify(await repl.execute('return await tab.getAXState({full:true})', signal())),
        /Fixture action/
    );
    let release!: () => void;
    let started!: () => void;
    const reached = new Promise<void>(resolve => {
        started = resolve;
    });
    HostedTab.prototype.agentObservation = async function (...args) {
        const result = await original.apply(this, args);
        started();
        await new Promise<void>(resolve => {
            release = resolve;
        });
        return result;
    };
    const pending = repl.execute('return await tab.getAXState()', signal());
    const outcome = pending.then(
        () => undefined,
        error => error as Error
    );
    await reached;
    await hosted.request(
        LOCAL_OWNER_ACTOR,
        owner.chatId,
        { action: 'open', sessionId: 'fixture-session', url },
        signal()
    );
    release();
    assert.ok(await outcome, 'Takeover must reject the held observation');
    assert.equal(broker.valid(owner, grant.leaseId), false);
    console.log('PASS hosted tab → explicit grant → BrowserRepl observation, detached viewer, held-result takeover');
} finally {
    HostedTab.prototype.agentObservation = original;
    broker.stop();
    await hosted.stop();
    server.stop(true);
}
