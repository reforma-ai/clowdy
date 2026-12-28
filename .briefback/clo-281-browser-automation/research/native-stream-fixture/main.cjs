const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, nativeImage, session } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = (name, value) => console.log(`${name}: ${JSON.stringify(value)}`);
const within = (promise, ms) =>
    Promise.race([promise, pause(ms).then(() => { throw new Error(`no answer in ${ms} ms`); })]);

const html = title => `<!doctype html><title>${title}</title><style>body{margin:0;background:#fff;height:3000px}
button{position:fixed;left:0;top:0;width:100px;height:60px}input{position:fixed;left:120px;top:10px;width:200px}
#m{position:fixed;left:0;bottom:0;width:20px;height:20px;background:#00f}</style>
<button></button><input id="i"><div id="m"></div><script>
window.clicks=0;document.querySelector('button').onclick=e=>{clicks++;window.trusted=e.isTrusted;document.body.style.background=clicks%2?'#f00':'#fff'};
if(location.search==='?moving'){let x=0;const s=()=>{x=(x+3)%400;m.style.left=x+'px';requestAnimationFrame(s)};s()}</script>`;

/** A viewer on whichever debugger session the tab has, attaching one of its own only when there is none. */
class Cast {
    frames = [];
    constructor(contents) {
        this.contents = contents;
        this.onMessage = (_event, method, params) => {
            if (method !== 'Page.screencastFrame') return;
            this.frames.push({ at: Date.now(), ...params });
            void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
        };
    }
    send(method, params = {}) { return this.contents.debugger.sendCommand(method, params); }
    async start() {
        this.owned = !this.contents.debugger.isAttached();
        if (this.owned) this.contents.debugger.attach('1.3');
        this.contents.debugger.on('message', this.onMessage);
        await this.send('Page.enable');
        await this.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 });
    }
    async stop() {
        await this.send('Page.stopScreencast').catch(() => undefined);
        this.contents.debugger.off('message', this.onMessage);
        if (this.owned && this.contents.debugger.isAttached()) this.contents.debugger.detach();
    }
    async click(x, y) {
        const mouse = { x, y, button: 'left', clickCount: 1 };
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...mouse });
        await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...mouse });
    }
}
const last = cast => {
    const frame = cast.frames.at(-1);
    if (!frame) return null;
    const { deviceWidth, deviceHeight, pageScaleFactor, timestamp } = frame.metadata;
    return { css: [deviceWidth, deviceHeight], jpeg: Object.values(nativeImage.createFromBuffer(Buffer.from(frame.data, 'base64')).getSize()),
        kb: Math.round((frame.data.length * 0.75) / 1024), scale: pageScaleFactor, timestamp: typeof timestamp };
};
const isRed = data => {
    const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
    const { width, height } = image.getSize();
    const [b, g, r] = image.crop({ x: width >> 1, y: height >> 1, width: 1, height: 1 }).toBitmap();
    return r > 200 && g < 80 && b < 80;
};
async function clickToFrame(cast, count = 10) {
    const times = [];
    for (let i = 0; i < count; i++) {
        const want = !(await cast.contents.executeJavaScript('clicks%2===1'));
        const from = cast.frames.length;
        const start = Date.now();
        await within(cast.click(50, 30), 2000);
        let hit;
        while (!hit && Date.now() - start < 2000) {
            hit = cast.frames.slice(from).find(frame => isRed(frame.data) === want);
            if (!hit) await pause(2);
        }
        times.push(hit ? hit.at - start : null);
        await pause(60);
    }
    return { ms: times.sort((a, b) => a - b), trusted: await cast.contents.executeJavaScript('trusted') };
}
async function typed(cast, text) {
    await cast.click(200, 20);
    await cast.send('Input.insertText', { text });
    return cast.contents.executeJavaScript('({value:i.value,active:document.activeElement===i,focus:document.hasFocus()})');
}

app.whenReady().then(async () => {
    const { BrowserViews } = require(path.join(root, 'views.cjs'));
    const { BrowserAgent } = require(path.join(root, 'agent.cjs'));
    const server = http.createServer((request, response) => response.setHeader('content-type', 'text/html').end(html(request.url)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 900, height: 700, focusable: false });
    await window.loadURL('data:text/html,<body>app</body>');
    window.showInactive();
    const views = new BrowserViews(window, session.fromPartition('persist:native-stream'), () => undefined);
    const area = { x: 10, y: 20, width: 700, height: 500 };
    views.execute({ type: 'space', space: 'p' });
    views.execute({ type: 'bounds', bounds: area });
    views.execute({ type: 'new', url: `${base}/hidden?moving` });
    views.execute({ type: 'new', url: `${base}/shown` });
    await pause(1200);
    const [hidden, shown] = views.state().tabs.map(tab => tab.id);
    report('tabs listed', views.agentTabs('p'));
    const pageOf = id => views.agentTab('p', id, false, false).contents;

    const cast = new Cast(pageOf(shown));
    await cast.start();
    await pause(300);
    report('1 shown tab frame', last(cast));
    report('1 shown tab click to frame', await clickToFrame(cast));
    report('1 shown tab typing', await typed(cast, 'Привет 👋'));
    report('1 app window focused by input', { focused: window.isFocused(), any: !!BrowserWindow.getFocusedWindow() });

    // The size: what the viewer asks for reaches the page in the app as well.
    await cast.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 700, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    report('2 viewer size on the shown tab', { frame: last(cast), page: await cast.contents.executeJavaScript('[innerWidth,innerHeight]') });
    await cast.send('Emulation.clearDeviceMetricsOverride');
    await cast.stop();

    const other = new Cast(pageOf(hidden));
    await other.start();
    await pause(1000);
    report('3 hidden tab without a host', { frames: other.frames.length });
    // Two hooks are all `BrowserViews` needs to host a tab in its invisible window.
    views.hasBackgroundLease = id => id === hidden;
    views.agentState = id => (id === hidden ? { phase: 'active' } : undefined);
    views.agentChanged();
    await pause(400);
    let from = other.frames.length;
    await pause(2000);
    report('3 hidden tab in its host', { fps: (other.frames.length - from) / 2, frame: last(other), selectedStays: views.state().selectedId === shown });
    await other.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    report('3 hidden tab at the viewer size', { frame: last(other), page: await other.contents.executeJavaScript('[innerWidth,innerHeight]'), shownPage: await pageOf(shown).executeJavaScript('[innerWidth,innerHeight]') });
    report('3 hidden tab click to frame', await clickToFrame(other));
    report('3 hidden tab typing', await typed(other, 'hidden'));
    for (const [name, change, back] of [
        ['hidden window', () => window.hide(), () => window.showInactive()],
        ['minimized window', () => window.minimize(), () => window.restore()],
    ]) {
        change();
        await pause(700);
        from = other.frames.length;
        await pause(2000);
        report(`4 hidden tab, ${name}`, { fps: (other.frames.length - from) / 2 });
        back();
        await pause(500);
    }
    await other.stop();
    views.hasBackgroundLease = undefined;
    views.agentState = undefined;
    views.agentChanged();

    // An agent holds the only debugger of the tab. The viewer shares that session.
    const agent = new BrowserAgent(() => undefined);
    const ask = action => agent.execute({ type: 'action', actionId: 'a', leaseId: 'l', runId: 'r', chatId: 'c', spaceId: 'p', action }, views);
    await ask({ type: 'open', url: `${base}/agent?moving` });
    const agentTab = views.state().selectedId;
    const watch = new Cast(pageOf(agentTab));
    await pause(800);
    await watch.start();
    await pause(500);
    const before = watch.frames.length;
    await ask({ type: 'click', target: { x: 50, y: 30 } });
    const shot = await ask({ type: 'screenshot' });
    const seen = await ask({ type: 'observe' }).then(result => !!result.text, error => error.message);
    await pause(500);
    report('5 viewer on the agent’s session', { sharedSession: !watch.owned, framesDuringActions: watch.frames.length - before, frame: last(watch),
        agentClicked: await watch.contents.executeJavaScript('clicks'), screenshot: !!(shot.image ?? shot.data ?? shot.screenshot), observe: seen, phase: views.state().tabs.find(t => t.id === agentTab).control?.phase });
    const sizes = new Set(watch.frames.map(frame => `${frame.metadata.deviceWidth}x${frame.metadata.deviceHeight}`));
    report('5 frame sizes seen while the agent worked', [...sizes]);
    // The lease ends and takes its session with it.
    agent.end('l');
    await pause(500);
    from = watch.frames.length;
    await pause(700);
    report('5 after the agent left', { attached: watch.contents.debugger.isAttached(), frames: watch.frames.length - from });
    await watch.start();
    await pause(700);
    report('5 viewer attached again', { owned: watch.owned, frames: watch.frames.length - from });
    // The viewer holds it first; an agent arrives.
    const second = await agent.execute({ type: 'action', actionId: 'b', leaseId: 'm', runId: 'r2', chatId: 'c2', spaceId: 'p', action: { type: 'open', url: `${base}/agent?moving`, tabId: agentTab } }, views).then(() => 'opened', error => error.message);
    report('6 agent opens a tab the viewer attached to', second);
    server.close();
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
