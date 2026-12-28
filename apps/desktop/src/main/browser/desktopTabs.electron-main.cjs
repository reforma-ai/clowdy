const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, nativeImage, session } = require('electron');

const root = process.env.CLOWDY_DESKTOP_TABS_CHECK_DIR;
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = (name, value) => console.log(`${name}: ${JSON.stringify(value)}`);

const html = title => `<!doctype html><title>${title}</title><style>
body{margin:0;background:#fff;height:3000px}
button{position:fixed;left:0;top:0;width:100px;height:60px}
input{position:fixed;left:120px;top:10px;width:200px}
#m{position:fixed;left:0;bottom:0;width:20px;height:20px;background:#00f}
</style>
<button id="b"></button><input id="i"><div id="m"></div>
<script>
window.clicks=0;
window.trusted=false;
document.getElementById('b').onclick=e=>{
    window.clicks++;
    window.trusted=e.isTrusted;
    document.body.style.background=window.clicks%2?'#f00':'#fff';
};
if(location.search.includes('stay')){
    window.addEventListener('beforeunload',e=>{e.preventDefault();e.returnValue='';});
}
if(location.search.includes('moving')){
    let x=0;
    const step=()=>{x=(x+3)%400;document.getElementById('m').style.left=x+'px';requestAnimationFrame(step);};
    step();
}
</script>`;

/** Minimal RFC 6455 WebSocket server over node:http so the check needs zero extra packages. */
function startFakeDaemon(expectedToken) {
    const sockets = new Set();
    let onConnection;
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    server.on('upgrade', (req, socket) => {
        const protocols = String(req.headers['sec-websocket-protocol'] || '')
            .split(',')
            .map(part => part.trim())
            .filter(Boolean);
        assert.equal(req.url, '/v1/browser/tabs', `unexpected path: ${req.url}`);
        assert.ok(protocols.includes('clowdy.browser-tabs.v1'), 'missing subprotocol');
        const expectedProto = `clowdy.token.${Buffer.from(expectedToken, 'utf8').toString('base64url')}`;
        assert.ok(protocols.includes(expectedProto), 'missing token subprotocol');
        const key = req.headers['sec-websocket-key'];
        const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
                'Upgrade: websocket\r\n' +
                'Connection: Upgrade\r\n' +
                `Sec-WebSocket-Accept: ${accept}\r\n` +
                'Sec-WebSocket-Protocol: clowdy.browser-tabs.v1\r\n\r\n'
        );
        const peer = createWsPeer(socket);
        sockets.add(peer);
        socket.on('close', () => sockets.delete(peer));
        onConnection?.(peer);
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({
                port: server.address().port,
                waitConnection: () =>
                    new Promise(res => {
                        onConnection = res;
                    }),
                closeAll: () => {
                    for (const peer of sockets) peer.close();
                },
                close: () => new Promise(res => server.close(res)),
            });
        });
    });
}

function encodeWsFrame(opcode, payload) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    let header;
    if (body.length < 126) {
        header = Buffer.from([0x80 | opcode, body.length]);
    } else if (body.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(body.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    return Buffer.concat([header, body]);
}

function createWsPeer(socket) {
    let buffer = Buffer.alloc(0);
    const messages = [];
    const pending = new Map();
    const events = [];
    const sizes = [];
    const detached = [];
    let nextId = 1;
    let messageWaiters = [];

    const notify = msg => {
        messages.push(msg);
        if (msg.type === 'result' || msg.type === 'error') {
            const waiter = pending.get(msg.id);
            if (waiter) {
                pending.delete(msg.id);
                if (msg.type === 'result') waiter.resolve(msg.result);
                else waiter.reject(Object.assign(new Error(msg.message), { refused: msg.refused }));
            }
        } else if (msg.type === 'event') {
            events.push(msg);
            if (msg.method === 'Page.screencastFrame' && typeof msg.params?.sessionId === 'number') {
                void request({
                    type: 'command',
                    attachmentId: msg.attachmentId,
                    method: 'Page.screencastFrameAck',
                    params: { sessionId: msg.params.sessionId },
                }).catch(() => undefined);
            }
        } else if (msg.type === 'size') {
            sizes.push(msg);
        } else if (msg.type === 'detached') {
            detached.push(msg.attachmentId);
        }
        const waiters = messageWaiters;
        messageWaiters = [];
        for (const wake of waiters) wake();
    };

    socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
            const first = buffer[0];
            const second = buffer[1];
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let len = second & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (buffer.length < 4) return;
                len = buffer.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (buffer.length < 10) return;
                len = Number(buffer.readBigUInt64BE(2));
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (buffer.length < offset + maskLen + len) return;
            const mask = masked ? buffer.subarray(offset, offset + 4) : null;
            const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
            buffer = buffer.subarray(offset + maskLen + len);
            if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            if (opcode === 0x8) {
                socket.end();
                return;
            }
            if (opcode === 0x9) {
                socket.write(encodeWsFrame(0xa, payload));
                continue;
            }
            if (opcode === 0x1) notify(JSON.parse(payload.toString('utf8')));
        }
    });

    const sendRaw = obj => socket.write(encodeWsFrame(0x1, JSON.stringify(obj)));
    const request = (payload, timeoutMs = 8000) => {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`Timeout waiting for reply to ${payload.type} (id=${id})`));
            }, timeoutMs);
            pending.set(id, {
                resolve: value => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: error => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            sendRaw({ ...payload, id });
        });
    };
    const waitFor = async (predicate, timeoutMs = 6000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
            if (Date.now() >= deadline) throw new Error('waitFor timed out');
            await Promise.race([
                new Promise(resolve => messageWaiters.push(resolve)),
                pause(Math.min(50, Math.max(1, deadline - Date.now()))),
            ]);
        }
    };
    return {
        messages,
        events,
        sizes,
        detached,
        sendRaw,
        request,
        waitFor,
        close: () => {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.destroy();
        },
    };
}

async function waitNewFrames(peer, attachmentId, minCount = 1, timeoutMs = 4000) {
    const start = peer.events.filter(
        e => e.attachmentId === attachmentId && e.method === 'Page.screencastFrame'
    ).length;
    await peer.waitFor(() => {
        const list = peer.events.filter(e => e.attachmentId === attachmentId && e.method === 'Page.screencastFrame');
        return list.length - start >= minCount;
    }, timeoutMs);
    return peer.events.filter(e => e.attachmentId === attachmentId && e.method === 'Page.screencastFrame').slice(start);
}

async function clickViaClient(peer, attachmentId, x, y) {
    const mouse = { x, y, button: 'left', clickCount: 1 };
    await peer.request({
        type: 'command',
        attachmentId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', buttons: 1, ...mouse },
    });
    await peer.request({
        type: 'command',
        attachmentId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', buttons: 0, ...mouse },
    });
}

async function typeViaClient(peer, attachmentId, text) {
    await clickViaClient(peer, attachmentId, 200, 20);
    await peer.request({
        type: 'command',
        attachmentId,
        method: 'Input.insertText',
        params: { text },
    });
}

app.whenReady()
    .then(async () => {
        const { BrowserViews } = require(path.join(root, 'views.cjs'));
        const { BrowserAgent } = require(path.join(root, 'agent.cjs'));
        const { DesktopTabs } = require(path.join(root, 'desktop-tabs.cjs'));

        const localHtmlPath = path.join(root, 'local.html');
        fs.writeFileSync(localHtmlPath, '<!doctype html><title>Secret Local</title><body>local</body>');
        const localFileHref = pathToFileURL(localHtmlPath).href;

        const server = http.createServer((req, res) => res.setHeader('content-type', 'text/html').end(html(req.url)));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${server.address().port}`;

        const token = 'check-token-123';
        const fakeDaemon = await startFakeDaemon(token);
        const connected = fakeDaemon.waitConnection();

        const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 900, height: 700, focusable: false });
        await window.loadURL('data:text/html,<body>app</body>');
        window.showInactive();

        const views = new BrowserViews(window, session.fromPartition('persist:desktop-tabs-check'), () => undefined);
        const agent = new BrowserAgent(() => undefined);
        agent.bind(views);
        const client = new DesktopTabs({ views: () => [views] });
        client.setDaemon({ url: `http://127.0.0.1:${fakeDaemon.port}`, token });

        const peer = await connected;
        await peer.waitFor(() => peer.messages.some(m => m.type === 'hello'));
        assert.equal(peer.messages[0].version, 1, 'hello version must be 1');
        report('0 hello', peer.messages[0]);

        const area = { x: 10, y: 20, width: 700, height: 500 };
        views.execute({ type: 'space', space: 'space-1' });
        views.execute({ type: 'bounds', bounds: area });
        views.execute({ type: 'new', url: localFileHref });
        views.execute({ type: 'new', url: `${base}/hidden?moving` });
        views.execute({ type: 'new', url: `${base}/shown?moving` });
        await pause(1200);

        const listed = await peer.request({ type: 'list', spaceId: 'space-1' });
        assert.equal(listed.length, 3, 'expected 3 tabs');
        const fileEntry = listed.find(t => !t.url);
        assert.ok(fileEntry, 'file: tab must have no url');
        assert.equal(fileEntry.title, undefined, 'file: tab must have no title');
        const hiddenTab = listed.find(t => t.url && t.url.includes('/hidden'));
        const shownTab = listed.find(t => t.url && t.url.includes('/shown'));
        assert.ok(hiddenTab && shownTab);
        assert.equal(shownTab.selected, true);
        assert.equal(hiddenTab.selected, false);
        assert.equal(shownTab.controlled, false);
        report('1 list', { count: listed.length, fileRedacted: !fileEntry.url && !fileEntry.title });

        // Open without changing selection or focus.
        const opened = await peer.request({ type: 'open', spaceId: 'space-1', url: `${base}/stay?stay&moving` });
        assert.ok(opened.tabId);
        assert.equal(views.state().selectedId, shownTab.tabId, 'open must not change selection');
        assert.equal(window.isFocused(), false, 'open must not focus window');
        await pause(800);
        report('2 open', { tabId: opened.tabId, selectionUnchanged: views.state().selectedId === shownTab.tabId });

        // Refuse non-web attach and unknown tab attach.
        await assert.rejects(
            peer.request({
                type: 'attach',
                attachmentId: crypto.randomUUID(),
                spaceId: 'space-1',
                tabId: fileEntry.tabId,
            })
        );
        await assert.rejects(
            peer.request({ type: 'attach', attachmentId: crypto.randomUUID(), spaceId: 'space-1', tabId: 'missing' })
        );

        const pageOf = id => views.desktopTab('space-1', id).contents;

        // --- Scenario A: Viewer on shown tab, scaled viewport, autoSize ignored, trusted input ---
        const shownAtt = crypto.randomUUID();
        const attachedShown = await peer.request({
            type: 'attach',
            attachmentId: shownAtt,
            spaceId: 'space-1',
            tabId: shownTab.tabId,
        });
        assert.equal(attachedShown.width, 700);
        assert.equal(attachedShown.height, 500);
        assert.ok(attachedShown.frameId);
        await peer.request({
            type: 'command',
            attachmentId: shownAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 },
        });
        // Disallowed method & address refused.
        await assert.rejects(
            peer.request({
                type: 'command',
                attachmentId: shownAtt,
                method: 'Runtime.evaluate',
                params: { expression: '1' },
            })
        );
        await assert.rejects(
            peer.request({
                type: 'command',
                attachmentId: shownAtt,
                method: 'Page.navigate',
                params: { url: 'file:///etc/passwd' },
            })
        );
        // Shown tab ignores autoSize.
        const keptSize = await peer.request({
            type: 'viewport',
            attachmentId: shownAtt,
            viewport: null,
            autoSize: { width: 1100, height: 800 },
        });
        assert.equal(keptSize.width, 700);
        assert.equal(keptSize.height, 500);
        // Chosen viewport (scaled inside 700x500 panel -> scale < 1): metadata normalized & click scaled.
        const scaledVp = { width: 402, height: 874, deviceScaleFactor: 2, mobile: true, device: 'iphone-18-pro' };
        const afterVp = await peer.request({
            type: 'viewport',
            attachmentId: shownAtt,
            viewport: scaledVp,
            autoSize: { width: 1100, height: 800 },
        });
        assert.equal(afterVp.width, 402);
        assert.equal(afterVp.height, 874);
        assert.ok(views.agentInputScale(shownTab.tabId) < 1, 'expected scaled-down view');
        await pause(300);
        const scaledFrames = await waitNewFrames(peer, shownAtt, 2);
        const lastMeta = scaledFrames.at(-1).params.metadata;
        assert.ok(Math.abs(lastMeta.deviceWidth - 402) <= 1, `expected deviceWidth ~402, got ${lastMeta.deviceWidth}`);
        assert.ok(
            Math.abs(lastMeta.deviceHeight - 874) <= 1,
            `expected deviceHeight ~874, got ${lastMeta.deviceHeight}`
        );
        await clickViaClient(peer, shownAtt, 50, 30);
        await typeViaClient(peer, shownAtt, 'Привет 👋');
        const shownDom = await pageOf(shownTab.tabId).executeJavaScript(
            '({clicks:window.clicks,trusted:window.trusted,val:document.getElementById("i").value})'
        );
        assert.equal(shownDom.clicks, 1);
        assert.equal(shownDom.trusted, true);
        assert.equal(shownDom.val, 'Привет 👋');
        assert.equal(window.isFocused(), false, 'input must not focus window');
        // Reset viewport back to Auto.
        await peer.request({
            type: 'viewport',
            attachmentId: shownAtt,
            viewport: null,
            autoSize: { width: 1100, height: 800 },
        });
        report('3 shown + scaled', { dom: shownDom, meta: [lastMeta.deviceWidth, lastMeta.deviceHeight] });

        // --- Scenario B: Tab going on show <-> off show keeps streaming and emits size events ---
        const sizesBefore = peer.sizes.length;
        // Switch selection away -> shownTab moves off show to background host and takes autoSize 1100x800.
        views.execute({ type: 'select', id: hiddenTab.tabId });
        await peer.waitFor(() =>
            peer.sizes.slice(sizesBefore).some(s => s.attachmentId === shownAtt && s.size.width === 1100)
        );
        const offFrames = await waitNewFrames(peer, shownAtt, 2);
        assert.ok(offFrames.length >= 2, 'frames must keep coming after tab goes off show');
        await clickViaClient(peer, shownAtt, 50, 30);
        assert.equal(await pageOf(shownTab.tabId).executeJavaScript('window.clicks'), 2);
        // Bring back on show -> takes panel size 700x500 again and keeps streaming.
        const sizesBeforeBack = peer.sizes.length;
        views.execute({ type: 'select', id: shownTab.tabId });
        await peer.waitFor(() =>
            peer.sizes.slice(sizesBeforeBack).some(s => s.attachmentId === shownAtt && s.size.width === 700)
        );
        const backFrames = await waitNewFrames(peer, shownAtt, 2);
        assert.ok(backFrames.length >= 2, 'frames must keep coming after tab returns on show');
        peer.sendRaw({ type: 'detach', attachmentId: shownAtt });
        await pause(100);
        assert.equal(
            pageOf(shownTab.tabId).debugger.isAttached(),
            false,
            'debugger must detach after last viewer leaves'
        );
        report('4 on/off show', { offFrames: offFrames.length, backFrames: backFrames.length });

        // --- Scenario C: Viewer then Agent, Agent leaves while viewer watches ---
        const viewerFirstAtt = crypto.randomUUID();
        await peer.request({
            type: 'attach',
            attachmentId: viewerFirstAtt,
            spaceId: 'space-1',
            tabId: hiddenTab.tabId,
        });
        await peer.request({
            type: 'viewport',
            attachmentId: viewerFirstAtt,
            viewport: null,
            autoSize: { width: 960, height: 640 },
        });
        await peer.request({
            type: 'command',
            attachmentId: viewerFirstAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 },
        });
        await waitNewFrames(peer, viewerFirstAtt, 2);

        const ask = (leaseId, chatId, action) =>
            agent.execute(
                {
                    type: 'action',
                    actionId: crypto.randomUUID(),
                    leaseId,
                    runId: `r-${leaseId}`,
                    chatId,
                    spaceId: 'space-1',
                    action,
                },
                views,
                false
            );
        await ask('lease-1', 'chat-1', { type: 'open', url: `${base}/hidden?moving`, tabId: hiddenTab.tabId });
        const listDuringAgent = await peer.request({ type: 'list', spaceId: 'space-1' });
        assert.equal(listDuringAgent.find(t => t.tabId === hiddenTab.tabId).controlled, true);
        await ask('lease-1', 'chat-1', { type: 'click', target: { x: 50, y: 30 } });
        const shot = await ask('lease-1', 'chat-1', { type: 'screenshot' });
        assert.ok(shot.image && shot.image.data);
        await waitNewFrames(peer, viewerFirstAtt, 2);
        // Agent leaves while viewer watches -> debugger stays attached, frames continue without re-attach!
        agent.end('lease-1');
        await pause(300);
        assert.equal(
            pageOf(hiddenTab.tabId).debugger.isAttached(),
            true,
            'session must stay attached when agent leaves'
        );
        assert.equal(peer.detached.includes(viewerFirstAtt), false, 'viewer must not be detached when agent leaves');
        const afterAgentLeftFrames = await waitNewFrames(peer, viewerFirstAtt, 2);
        await clickViaClient(peer, viewerFirstAtt, 50, 30);
        const hiddenDom = await pageOf(hiddenTab.tabId).executeJavaScript(
            '({clicks:window.clicks,trusted:window.trusted})'
        );
        assert.ok(hiddenDom.clicks >= 2 && hiddenDom.trusted === true);
        peer.sendRaw({ type: 'detach', attachmentId: viewerFirstAtt });
        await pause(100);
        assert.equal(pageOf(hiddenTab.tabId).debugger.isAttached(), false);
        report('5 viewer then agent', { framesAfterLeave: afterAgentLeftFrames.length, dom: hiddenDom });

        // --- Scenario D: Agent then Viewer, passive move vs deliberate takeover, agent leaves ---
        const openAgent = await ask('lease-2', 'chat-2', {
            type: 'open',
            url: `${base}/agent-first?moving`,
            newTab: true,
        });
        const agentTabId = openAgent.tabId;
        await pause(600);
        const viewerSecondAtt = crypto.randomUUID();
        await peer.request({
            type: 'attach',
            attachmentId: viewerSecondAtt,
            spaceId: 'space-1',
            tabId: agentTabId,
        });
        await peer.request({
            type: 'command',
            attachmentId: viewerSecondAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 },
        });
        await waitNewFrames(peer, viewerSecondAtt, 2);
        // Passive mouse move without button must NOT set userActiveMs.
        await peer.request({
            type: 'command',
            attachmentId: viewerSecondAtt,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseMoved', x: 80, y: 80, buttons: 0 },
        });
        const afterPassive = await ask('lease-2', 'chat-2', { type: 'observe' });
        assert.equal(afterPassive.userActiveMs, undefined, 'passive mouseMoved must not trigger takeover');
        // Deliberate click MUST trigger user takeover (userActiveMs set on lease).
        await clickViaClient(peer, viewerSecondAtt, 50, 30);
        const afterClick = await ask('lease-2', 'chat-2', { type: 'observe' });
        assert.equal(typeof afterClick.userActiveMs, 'number', 'deliberate press must trigger user takeover');
        agent.end('lease-2');
        await pause(300);
        assert.equal(pageOf(agentTabId).debugger.isAttached(), true);
        const afterSecondLeave = await waitNewFrames(peer, viewerSecondAtt, 2);
        peer.sendRaw({ type: 'detach', attachmentId: viewerSecondAtt });
        await pause(100);
        assert.equal(pageOf(agentTabId).debugger.isAttached(), false);
        report('6 agent then viewer + takeover', {
            userActiveMs: afterClick.userActiveMs,
            framesAfterLeave: afterSecondLeave.length,
        });

        // --- Scenario E: Two attachments on the same tab ---
        const attA = crypto.randomUUID();
        const attB = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: attA, spaceId: 'space-1', tabId: hiddenTab.tabId });
        await peer.request({ type: 'attach', attachmentId: attB, spaceId: 'space-1', tabId: hiddenTab.tabId });
        await peer.request({
            type: 'command',
            attachmentId: attA,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 },
        });
        await peer.request({
            type: 'command',
            attachmentId: attB,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 },
        });
        const [framesA, framesB] = await Promise.all([waitNewFrames(peer, attA, 2), waitNewFrames(peer, attB, 2)]);
        assert.ok(framesA.length >= 2 && framesB.length >= 2);
        await clickViaClient(peer, attB, 50, 30);
        // Detach A -> B keeps getting frames.
        peer.sendRaw({ type: 'detach', attachmentId: attA });
        await pause(100);
        const framesBAfter = await waitNewFrames(peer, attB, 2);
        assert.ok(framesBAfter.length >= 2);
        peer.sendRaw({ type: 'detach', attachmentId: attB });
        await pause(100);
        assert.equal(pageOf(hiddenTab.tabId).debugger.isAttached(), false);
        report('7 two attachments', {
            framesA: framesA.length,
            framesB: framesB.length,
            framesBAfter: framesBAfter.length,
        });

        // --- Scenario F: Page close (beforeunload refusal + real close) ---
        const stayAtt = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: stayAtt, spaceId: 'space-1', tabId: opened.tabId });
        await peer.request({
            type: 'command',
            attachmentId: stayAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 },
        });
        await waitNewFrames(peer, stayAtt, 1);
        // Interact with the page so Chromium honors beforeunload (user activation required for beforeunload).
        await clickViaClient(peer, stayAtt, 50, 30);
        const refusedClose = await peer.request({ type: 'close', spaceId: 'space-1', tabId: opened.tabId });
        assert.equal(refusedClose.closed, false, 'beforeunload page must report closed: false');
        assert.equal(peer.detached.includes(stayAtt), false, 'attachment must survive refused close');
        const afterRefusedFrames = await waitNewFrames(peer, stayAtt, 2);
        assert.ok(afterRefusedFrames.length >= 2);
        peer.sendRaw({ type: 'detach', attachmentId: stayAtt });

        const closeAtt = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: closeAtt, spaceId: 'space-1', tabId: agentTabId });
        await peer.request({
            type: 'command',
            attachmentId: closeAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 },
        });
        await waitNewFrames(peer, closeAtt, 1);
        const realClose = await peer.request({ type: 'close', spaceId: 'space-1', tabId: agentTabId });
        assert.equal(realClose.closed, true, 'normal page close must report closed: true');
        await peer.waitFor(() => peer.detached.includes(closeAtt));
        report('8 page close', { refusedClosed: refusedClose.closed, realClosed: realClose.closed });

        // --- Scenario G: Page dialogs (shown stays for app, hidden passes to viewer, agent handles its own) ---
        const shownDlgAtt = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: shownDlgAtt, spaceId: 'space-1', tabId: shownTab.tabId });
        const shownDlgBefore = peer.events.filter(
            e => e.attachmentId === shownDlgAtt && e.method === 'Page.javascriptDialogOpening'
        ).length;
        // Fire confirm() on a shown tab with no viewer input -> must NOT be forwarded to the viewer.
        await pageOf(shownTab.tabId).executeJavaScript(
            'setTimeout(() => { window.shownDialogAnswer = confirm("stay in app"); }, 0); void 0'
        );
        await pause(400);
        const shownDlgAfter = peer.events.filter(
            e => e.attachmentId === shownDlgAtt && e.method === 'Page.javascriptDialogOpening'
        ).length;
        assert.equal(shownDlgAfter, shownDlgBefore, 'shown tab dialog must not be forwarded to viewer');
        // App handles the dialog directly so the page unblocks cleanly.
        await pageOf(shownTab.tabId).debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false });
        await pause(100);
        assert.equal(await pageOf(shownTab.tabId).executeJavaScript('window.shownDialogAnswer'), false);
        peer.sendRaw({ type: 'detach', attachmentId: shownDlgAtt });
        await pause(100);

        // Hidden tab dialog -> passed to viewer; after viewer answers, page continues running.
        const hiddenDlgAtt = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: hiddenDlgAtt, spaceId: 'space-1', tabId: hiddenTab.tabId });
        const hiddenDlgBefore = peer.events.filter(
            e => e.attachmentId === hiddenDlgAtt && e.method === 'Page.javascriptDialogOpening'
        ).length;
        await pageOf(hiddenTab.tabId).executeJavaScript(
            'setTimeout(() => { window.hiddenDialogAnswer = confirm("hidden dialog"); window.afterHiddenDialog = true; }, 0); void 0'
        );
        await peer.waitFor(
            () =>
                peer.events.filter(e => e.attachmentId === hiddenDlgAtt && e.method === 'Page.javascriptDialogOpening')
                    .length > hiddenDlgBefore
        );
        await peer.request({
            type: 'command',
            attachmentId: hiddenDlgAtt,
            method: 'Page.handleJavaScriptDialog',
            params: { accept: true },
        });
        await pause(100);
        const hiddenDlgResult = await pageOf(hiddenTab.tabId).executeJavaScript(
            '({answer: window.hiddenDialogAnswer, after: window.afterHiddenDialog})'
        );
        assert.deepEqual(hiddenDlgResult, { answer: true, after: true });

        // Under an agent -> dialog is NOT forwarded to viewer, and the agent handles it as before.
        await ask('lease-dlg', 'chat-dlg', { type: 'open', url: `${base}/hidden?moving`, tabId: hiddenTab.tabId });
        const agentDlgBefore = peer.events.filter(
            e => e.attachmentId === hiddenDlgAtt && e.method === 'Page.javascriptDialogOpening'
        ).length;
        await pageOf(hiddenTab.tabId).executeJavaScript(
            'setTimeout(() => { window.agentDialogAnswer = confirm("agent dialog"); }, 0); void 0'
        );
        await pause(300);
        const agentDlgAfter = peer.events.filter(
            e => e.attachmentId === hiddenDlgAtt && e.method === 'Page.javascriptDialogOpening'
        ).length;
        assert.equal(agentDlgAfter, agentDlgBefore, 'agent tab dialog must not be forwarded to viewer');
        await ask('lease-dlg', 'chat-dlg', { type: 'dialog', action: 'accept' });
        await pause(100);
        assert.equal(await pageOf(hiddenTab.tabId).executeJavaScript('window.agentDialogAnswer'), true);
        peer.sendRaw({ type: 'detach', attachmentId: hiddenDlgAtt });
        await pause(100);
        report('9 page dialogs', { shownSuppressed: true, hiddenAnswered: hiddenDlgResult, agentHandled: true });

        // --- Scenario H: Closing a tab controlled by an active or paused agent ---
        // Pause lease-dlg on hiddenTab, then close a dedicated tab with a paused agent + a beforeunload tab with an active agent.
        agent.end('lease-dlg');
        await pause(200);
        const pausedAgentOpen = await ask('lease-paused-close', 'chat-close-1', {
            type: 'open',
            url: `${base}/close-paused?moving`,
            newTab: true,
        });
        views.onAgentCommand(pausedAgentOpen.tabId, 'pause');
        assert.equal(views.isTabControlled(pausedAgentOpen.tabId), true);
        const closedPaused = await peer.request({
            type: 'close',
            spaceId: 'space-1',
            tabId: pausedAgentOpen.tabId,
        });
        assert.equal(closedPaused.closed, true, 'closing a paused-agent tab must succeed');

        const activeAgentStay = await ask('lease-active-stay', 'chat-close-2', {
            type: 'open',
            url: `${base}/stay-agent?stay&moving`,
            newTab: true,
        });
        await ask('lease-active-stay', 'chat-close-2', { type: 'click', target: { x: 50, y: 30 } });
        const closedActiveStay = await peer.request({
            type: 'close',
            spaceId: 'space-1',
            tabId: activeAgentStay.tabId,
        });
        assert.equal(
            closedActiveStay.closed,
            false,
            'beforeunload page under an agent must still report closed: false'
        );
        assert.equal(views.isTabControlled(activeAgentStay.tabId), false, 'agent lease must end on close');
        report('10 close under agent', {
            pausedClosed: closedPaused.closed,
            activeStayClosed: closedActiveStay.closed,
        });

        // --- Scenario I: Socket loss ends all attachments and detaches debugger ---
        const dropAtt = crypto.randomUUID();
        await peer.request({ type: 'attach', attachmentId: dropAtt, spaceId: 'space-1', tabId: hiddenTab.tabId });
        await peer.request({
            type: 'command',
            attachmentId: dropAtt,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 900, everyNthFrame: 1 },
        });
        await waitNewFrames(peer, dropAtt, 1);
        assert.equal(pageOf(hiddenTab.tabId).debugger.isAttached(), true);
        fakeDaemon.closeAll();
        await pause(300);
        assert.equal(pageOf(hiddenTab.tabId).debugger.isAttached(), false, 'socket loss must detach debugger');
        report('11 socket loss', { detached: !pageOf(hiddenTab.tabId).debugger.isAttached() });

        client.close();
        views.dispose();
        await fakeDaemon.close();
        server.close();
        console.log('ALL CHECKS PASSED');
        app.exit(0);
    })
    .catch(error => {
        console.error('CHECK FAILED:', error);
        app.exit(1);
    });
