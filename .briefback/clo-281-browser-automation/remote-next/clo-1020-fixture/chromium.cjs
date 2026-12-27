const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { observeBrowserPage } = require('./observation.cjs');
const { BrowserSnapshot } = require('./snapshot.cjs');
const { insertBrowserText, pressBrowserKey } = require('./input.cjs');
const { serve, ref } = require('./page.cjs');

(async () => {
    const directory = await mkdtemp('/tmp/clo1020-chromium-');
    const { server, url } = await serve();
    const child = spawn('/usr/bin/chromium-headless-shell', [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--remote-debugging-pipe', '--site-per-process', `--user-data-dir=${directory}`, 'about:blank',
    ], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const exited = new Promise(resolve => child.on('exit', resolve));
    const pending = new Map();
    let sequence = 0;
    let unread = '';
    let onEvent = () => {};
    child.stdio[4].on('data', data => {
        unread += data;
        let end;
        while ((end = unread.indexOf('\0')) >= 0) {
            const message = JSON.parse(unread.slice(0, end));
            unread = unread.slice(end + 1);
            if (message.id === undefined) onEvent(message);
            else {
                const waiter = pending.get(message.id);
                if (!waiter) continue;
                pending.delete(message.id);
                clearTimeout(waiter.timer);
                if (message.error) waiter.reject(new Error(message.error.message));
                else waiter.resolve(message.result ?? {});
            }
        }
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => reject(new Error(`CDP timeout ${method}: ${stderr}`)), 10_000);
        pending.set(id, { resolve, reject, timer });
        child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    try {
        const version = await send('Browser.getVersion');
        const { targetId } = await send('Target.createTarget', { url: 'about:blank', width: 1000, height: 800 });
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        const pageSend = (method, params, childSession) => send(method, params, childSession ?? sessionId);
        const snapshot = new BrowserSnapshot();
        let currentURL = 'about:blank';
        let active = true;
        let loaded;
        const load = new Promise(resolve => { loaded = resolve; });
        let frames = 0;
        onEvent = message => {
            if (message.sessionId !== sessionId) return;
            if (message.method === 'Page.frameNavigated' && !message.params.frame.parentId) {
                snapshot.navigation();
                currentURL = message.params.frame.url;
            }
            if (message.method === 'Page.loadEventFired') loaded();
            if (message.method === 'Page.screencastFrame') {
                frames++;
                void pageSend('Page.screencastFrameAck', { sessionId: message.params.sessionId });
            }
        };
        await pageSend('Page.enable');
        await pageSend('DOM.enable');
        await pageSend('Accessibility.enable');
        await pageSend('Page.navigate', { url });
        await load;
        const title = (await pageSend('Runtime.evaluate', { expression: 'document.title', returnByValue: true })).result.value;
        // The hosted adapter translates page-relative and child sessions, never viewer coordinates.
        const host = { send: pageSend, getTitle: () => title, getURL: () => currentURL };
        const check = () => { if (!active) throw new Error('Browser control is paused'); };
        const observe = (adapter = host) => observeBrowserPage(snapshot, adapter, { type: 'observe', full: true }, check);
        let observed = await observe();
        assert.match(observed.text, /Frame action/);
        assert.ok(snapshot.resolve(ref(observed.text, 'button', 'Frame action')).session, 'Expected a child target session');
        assert.doesNotMatch(observed.text, /not-for-output/);
        const inputRef = ref(observed.text, 'textbox', 'Name');
        const input = snapshot.resolve(inputRef);
        // Primitives only: hosted actions are not a second implementation of BrowserAgent's dispatcher.
        const { object } = await pageSend('DOM.resolveNode', { backendNodeId: input.backendNodeId }, input.session);
        await pageSend('DOM.focus', { objectId: object.objectId }, input.session);
        const inputHost = {
            send: pageSend,
            failClosed: async () => { active = false; await send('Target.closeTarget', { targetId }); },
        };
        await pageSend('Runtime.evaluate', { expression: `window.keyEvents=[]; for (const type of ['keydown','keyup']) document.addEventListener(type,e=>keyEvents.push([e.type,e.key]));` });
        await insertBrowserText(inputHost, { type: 'type', ref: null, text: 'Chromium 🦊é' }, check);
        await pressBrowserKey(inputHost, { type: 'key', ref: null, key: 'Backspace' }, check);
        const edited = await pageSend('Runtime.evaluate', { expression: 'document.querySelector("input").value', returnByValue: true });
        assert.equal(edited.result.value, 'Chromium 🦊');
        const keys = await pageSend('Runtime.evaluate', { expression: 'keyEvents', returnByValue: true });
        assert.deepEqual(keys.result.value, [['keydown','Backspace'],['keyup','Backspace']]);
        const save = snapshot.resolve(ref(observed.text, 'button', 'Save'));
        const { model } = await pageSend('DOM.getBoxModel', { backendNodeId: save.backendNodeId }, save.session);
        const x = (model.content[0] + model.content[2]) / 2;
        const y = (model.content[1] + model.content[5]) / 2;
        await pageSend('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', x, y, clickCount: 1 });
        await pageSend('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x, y, clickCount: 1 });
        observed = await observe();
        assert.match(observed.text, /Saved Chromium 🦊/);
        const picture = await pageSend('Page.captureScreenshot', { format: 'png' });
        assert.equal(Buffer.from(picture.data, 'base64').subarray(1, 4).toString(), 'PNG');
        // Exercise screencast lifecycle independently of the page attachment and observation.
        await pageSend('Page.startScreencast', { format: 'jpeg' });
        const deadline = Date.now() + 5000;
        while (!frames && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(frames > 0, 'No viewer frame');
        await pageSend('Page.stopScreencast');
        assert.match((await observe()).text, /No changes|Saved Chromium 🦊/);
        const generation = snapshot.generation;
        await pageSend('Page.navigate', { url: `${url}?next` });
        const nextDeadline = Date.now() + 5000;
        while (snapshot.generation === generation && Date.now() < nextDeadline)
            await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(snapshot.generation > generation);
        assert.notEqual(snapshot.resolve(inputRef).generation, snapshot.generation);
        await observe();
        let release;
        let started;
        const reached = new Promise(resolve => { started = resolve; });
        const heldHost = { ...host, send: async (method, ...params) => {
            const result = await pageSend(method, ...params);
            if (method === 'Page.getLayoutMetrics') {
                started();
                await new Promise(resolve => { release = resolve; });
            }
            return result;
        } };
        const held = observe(heldHost);
        const refused = assert.rejects(held, /paused/);
        await reached;
        active = false;
        release();
        await refused;
        await assert.rejects(observe(), /paused/);
        const { targetInfos } = await send('Target.getTargets');
        assert.ok(targetInfos.some(target => target.targetId === targetId && target.url === `${url}?next`));
        // Require a sandboxed renderer, not merely the absence of a --no-sandbox flag.
        const ps = await Promise.all((await require('node:fs/promises').readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async id => {
            try { return { cmd: await readFile(`/proc/${id}/cmdline`, 'utf8'), status: await readFile(`/proc/${id}/status`, 'utf8') }; }
            catch { return undefined; }
        }));
        const renderers = ps.filter(entry => entry?.cmd.includes('--type=renderer'));
        assert.ok(renderers.length > 0);
        assert.ok(renderers.every(entry => /Seccomp:\s+2/.test(entry.status) && /NoNewPrivs:\s+1/.test(entry.status)));
        assert.ok(renderers.every(entry => !entry.cmd.includes('--no-sandbox')));
        console.log(JSON.stringify({ host: 'Chromium', version: version.product, sandboxedRenderers: renderers.length,
            passed: ['debugging pipe adapter', 'observe child frame', 'password redaction', 'shared Unicode insertion and editing key pair', 'screenshot primitive',
                'observation before viewer and after screencast stops', 'navigation invalidates refs', 'same target', 'takeover rejects held result'] }));
    } finally {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        await exited;
        child.stderr.destroy();
        child.stdio[3].destroy();
        child.stdio[4].destroy();
        for (const item of pending.values()) clearTimeout(item.timer);
        server.closeAllConnections();
        server.close();
        await rm(directory, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exit(1); });
