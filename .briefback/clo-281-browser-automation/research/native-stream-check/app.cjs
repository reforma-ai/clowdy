const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, session } = require('electron');

const root = process.env.CLOWDY_TABS_CHECK_DIR;
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

const SPACE_AREA = { x: 10, y: 20, width: 700, height: 500 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const started = Date.now();
const report = (name, value = {}) => console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${name}: ${JSON.stringify(value)}`);
let step = '';
dialog.showMessageBoxSync = (_window, options) => {
    console.log(`CHECK FAILED: the app asks "${options.message}" at ${step}`);
    app.exit(1);
    return 0;
};
setTimeout(() => {
    console.log(`CHECK FAILED: stuck at ${step}`);
    app.exit(1);
}, 75_000);
const until = async (label, check, timeout = 9000) => {
    step = label;
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
        last = await Promise.race([check(), pause(3000).then(() => null)]);
        if (last) return last;
        await pause(40);
    }
    throw new Error(`Timed out: ${label}`);
};

const html = url => {
    const name = url.slice(1).split('?')[0];
    return `<!doctype html><meta charset="utf-8"><title>${name}</title><style>
body{margin:0;background:#fff;font:20px sans-serif}
button{position:fixed;left:0;top:0;width:100px;height:60px}input{position:fixed;left:120px;top:10px;width:200px;height:40px}
h1{position:fixed;left:20px;top:80px}</style><button>Press</button><input><h1>${name}</h1><script>
window.clicks=0;document.querySelector('button').onclick=e=>{window.clicks++;window.trusted=e.isTrusted;document.body.style.background=clicks%2?'#f00':'#fff'};
if(location.search.includes('stay'))addEventListener('beforeunload',e=>e.preventDefault());</script>`;
};

app.whenReady().then(async () => {
    const { BrowserViews } = require(path.join(root, 'browser.cjs'));
    const { BrowserAgent } = require(path.join(root, 'browserAgent.cjs'));
    const { DesktopTabs } = require(path.join(root, 'desktopTabs.cjs'));
    const info = read('connection.json');
    const server = http.createServer((req, res) => res.setHeader('content-type', 'text/html').end(html(req.url)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    fs.writeFileSync(path.join(root, 'local.html'), '<title>Secret local file</title>');

    // The Mac app: one window with its Browser panel.
    const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 900, height: 700, focusable: false, webPreferences: { backgroundThrottling: false } });
    await window.loadURL('data:text/html,<body>app</body>');
    window.showInactive();
    const views = new BrowserViews(window, session.fromPartition('persist:check'), () => undefined);
    const agent = new BrowserAgent(() => undefined);
    agent.bind(views);
    // The last messages of the app's socket, for a failure.
    const traffic = [];
    const parse = JSON.parse;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
        if (typeof data === 'string' && !data.includes('screencastFrame')) traffic.push(`> ${data.slice(0, 260)}`);
        return send.call(this, data);
    };
    JSON.parse = (text, ...rest) => {
        if (typeof text === 'string' && text.startsWith('{"type":"') && !text.includes('FrameAck')) traffic.push(`< ${text.slice(0, 260)}`);
        return parse(text, ...rest);
    };
    const client = new DesktopTabs({ views: () => [views] });
    views.execute({ type: 'space', space: info.projectId });
    views.execute({ type: 'bounds', bounds: SPACE_AREA });
    for (const url of [pathToFileURL(path.join(root, 'local.html')).href, `${base}/hidden`, `${base}/shown`])
        views.execute({ type: 'new', url });
    await pause(500);
    const tabs = () => views.desktopTabs(info.projectId);
    const tabOf = name => tabs().find(tab => tab.url?.includes(`/${name}`));
    const inPage = (name, code) => views.desktopTab(info.projectId, tabOf(name).tabId).contents.executeJavaScript(code);
    const shownSize = () => inPage('shown', '[innerWidth,innerHeight].join("x")');
    const shownId = tabOf('shown').tabId;

    // The web: the real panel in a separate session, over the relay.
    const viewer = new BrowserWindow({
        show: false, x: -5000, y: 0, width: 650, height: 680, useContentSize: true, frame: false,
        webPreferences: { partition: 'viewer', backgroundThrottling: false },
    });
    const problems = [];
    viewer.webContents.on('console-message', event => {
        if (event.level === 'error') problems.push(event.message);
    });
    await viewer.loadURL(`${read('vite.json').url}/?fixtures=static`);
    viewer.showInactive();
    const web = code => viewer.webContents.executeJavaScript(code);
    await until('fixture renderer', () => web('!!window.__clowdy?.root'), 40_000);
    const mounted = await web(
        `import('/@fs${process.env.CLOWDY_TABS_CHECK_VIEWER}').then(m => m.mount(${JSON.stringify({ ...info, daemon: undefined })}))`
    );
    assert.equal(mounted, true, 'the enrolled worker must advertise the tabs');
    const text = () => web('document.querySelector("#viewer").innerText');
    const strip = () => web('[...document.querySelectorAll("#viewer [role=tab]")].map(tab => tab.innerText.trim())');
    const shoot = async name => fs.writeFileSync(path.join(root, `${name}.png`), (await viewer.webContents.capturePage()).toPNG());
    // sendInputEvent needs a focused window, and nothing here may take the user's focus.
    viewer.webContents.debugger.attach('1.3');
    const input = (method, params) => viewer.webContents.debugger.sendCommand(method, params);
    await input('Emulation.setFocusEmulationEnabled', { enabled: true });
    const type = text => input('Input.insertText', { text });
    const enter = async () => {
        for (const kind of ['keyDown', 'keyUp'])
            await input('Input.dispatchKeyEvent', { type: kind, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(kind === 'keyDown' && { text: '\r' }) });
    };
    const press = async (x, y) => {
        const point = { x: Math.round(x), y: Math.round(y) };
        await input('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        for (const type of ['mousePressed', 'mouseReleased'])
            await input('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
        await pause(60);
    };
    const pressElement = async find => {
        const at = await until(`element ${find}`, () => web(`(()=>{const e=${find};if(!e)return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`));
        await press(at.x, at.y);
    };
    const tabElement = name => `[...document.querySelectorAll('#viewer [role=tab]')].find(tab => tab.innerText.trim() === ${JSON.stringify(name)})`;
    /** Presses the page at a point given in its own CSS pixels. */
    const pressPage = async (x, y, width, height) => {
        // A note slides in over the page, and a press meant for the page would land on it.
        const at = await until('picture of the page', () => web(`(()=>{const i=document.querySelector('#viewer img[src^="blob:"]');if(!i?.naturalWidth)return null;const r=i.getBoundingClientRect(),s=Math.min(r.width/i.naturalWidth,r.height/i.naturalHeight),w=i.naturalWidth*s,h=i.naturalHeight*s;const at={x:r.x+(r.width-w)/2+w*${x / width},y:r.y+(r.height-h)/2+h*${y / height},w,h};return document.elementFromPoint(at.x,at.y)?.closest('[data-toast-region]')?null:at})()`), 10_000);
        await press(at.x, at.y);
        return at;
    };
    const pictureIs = colour => web(`(()=>{const i=document.querySelector('#viewer img[src^="blob:"]');if(!i?.complete||!i.naturalWidth)return false;const c=document.createElement('canvas');c.width=c.height=1;const g=c.getContext('2d');g.drawImage(i,i.naturalWidth*.6,i.naturalHeight*.8,1,1,0,0,1,1);const [r,b]=[g.getImageData(0,0,1,1).data[0],g.getImageData(0,0,1,1).data[2]];return ${colour === 'red' ? 'r>200&&b<80' : 'r>200&&b>200'}})()`);
    const address = () => web('document.querySelector("#viewer input")?.value ?? null');

    try {
        await until('closed state', async () => (await text()).includes('Clowdy is not open'));
        await shoot('1-closed');
        report('app not connected says so');

        client.setDaemon(info.daemon);
        await until('the tabs', async () => (await strip()).length === 3);
        const names = await strip();
        assert.deepEqual([...names].sort(), ['Local page', 'hidden', 'shown']);
        assert.ok(!(await text()).includes('Secret'), 'a local file must not give its title away');
        await until('the page', () => pictureIs('white'));
        assert.equal(await address(), `${base}/shown`);
        await shoot('2-shown');
        report('connects by itself, lists the tabs, starts at the one selected in the app', { names });

        report('on show in the app', { visible: window.isVisible(), size: await shownSize(), hosted: !views.isTabOnShow(shownId) });
        // A page is as sharp as the screen while it is still, and lighter while it moves.
        const pictureWidth = () => web(`document.querySelector('#viewer img[src^="blob:"]')?.naturalWidth ?? 0`);
        const ratio = require('electron').screen.getPrimaryDisplay().scaleFactor;
        const sharp = Math.round(700 * Math.min(2, ratio));
        const near = width => async () => Math.abs((await pictureWidth()) - width) <= 2;
        await until('a sharp picture', near(sharp));
        await inPage('shown', `void(window.moving=setInterval(()=>{document.querySelector('h1').style.left=20+(performance.now()/5)%200+'px'},16))`);
        if (ratio >= 2) await until('a lighter picture while the page moves', near(1050));
        await pause(600);
        const whileMoving = await pictureWidth();
        await inPage('shown', `clearInterval(window.moving);document.querySelector('h1').style.left=''`);
        const stopped = Date.now();
        await until('a sharp picture of the still page', near(sharp));
        report('sharp while still, lighter while it moves', { still: sharp, whileMoving, sharpAgainMs: Date.now() - stopped });
        const before = await shownSize();
        await pause(Number(process.env.CLOWDY_TABS_CHECK_SETTLE ?? 700));
        const at = Date.now();
        const placed = await pressPage(50, 30, 700, 500);
        await until('the red page', () => pictureIs('red'));
        const click = Date.now() - at;
        assert.deepEqual(await inPage('shown', '[clicks,trusted]'), [1, true]);
        await pressPage(200, 30, 700, 500);
        for (const key of 'Hi5') await type(key);
        await until('typed text', async () => (await inPage('shown', 'document.querySelector("input").value')) === 'Hi5');
        assert.equal(await shownSize(), before, 'the tab on show keeps its size');
        assert.equal(window.isFocused(), false);
        report('click and typing on the tab on show', { click, pageInApp: before, pictureInWeb: [placed.w, placed.h] });

        await pressElement(tabElement('hidden'));
        await until('the hidden page', async () => (await address()) === `${base}/hidden` && (await pictureIs('white')));
        const size = await until('the size of the panel', async () => {
            const [w, h] = (await inPage('hidden', '[innerWidth,innerHeight]'));
            return Math.abs(w - 650) <= 2 && { w, h };
        });
        await until('a picture of that size', () => web(`(()=>{const i=document.querySelector('#viewer img[src^="blob:"]');return i&&Math.abs(i.naturalWidth/i.naturalHeight-${size.w / size.h})<.02})()`));
        await pressPage(50, 30, size.w, size.h);
        await until('the red hidden page', () => pictureIs('red'));
        assert.equal(views.state().selectedId, shownId, 'the app keeps its own selection');
        assert.equal(await inPage('hidden', 'devicePixelRatio'), ratio, 'a hidden tab is drawn as finely as the screen');
        await until('a sharp picture of the hidden tab', near(Math.round(size.w * Math.min(2, ratio))));
        assert.equal(await shownSize(), before);
        await shoot('3-hidden');
        report('hidden tab takes the size of the panel', size);

        // The Mac's window is hidden: its selected tab is as good as hidden, and comes back at its own size.
        await pressElement(tabElement('shown'));
        await until('the shown page', async () => (await address()) === `${base}/shown` && (await pictureIs('red')));
        await pause(500);
        const waits = [];
        // With the display off or locked, macOS already counts the window as hidden and reports no change.
        let silent = 0;
        const change = async (event, act) => {
            let heard = false;
            const hear = () => { heard = true; };
            window.once(event, hear);
            act();
            await pause(500);
            window.off(event, hear);
            if (heard) return;
            silent++;
            window.emit(event);
        };
        for (let round = 0; round < 3; round++) {
            await change('hide', () => window.hide());
            await until('the size of the panel for a hidden window', async () => (await shownSize()) === `${size.w}x${size.h}`);
            if (round) await pause(round * 300);
            const clicks = await inPage('shown', 'clicks');
            const start = Date.now();
            for (let tries = 0; (await inPage('shown', 'clicks')) === clicks; tries++) {
                if (tries > 12) throw new Error('No click arrives while the window is hidden');
                await pressPage(50, 30, size.w, size.h);
                await pause(200);
            }
            waits.push(Date.now() - start);
            await change('show', () => window.showInactive());
            await until('its own size again', async () => (await shownSize()) === before);
            await pause(300);
        }
        await shoot('3b-back');
        report('app window hidden and shown again', { clickWaits: waits, eventsSentByTheCheck: silent });
        await pressElement(tabElement('hidden'));
        await until('the hidden page again', async () => (await address()) === `${base}/hidden` && (await pictureIs('red')));
        await pause(500);

        const ask = action => agent.execute({ type: 'action', actionId: crypto.randomUUID(), leaseId: 'lease', runId: 'run', chatId: 'chat', spaceId: info.projectId, action }, views, false);
        await ask({ type: 'open', url: `${base}/hidden`, tabId: tabOf('hidden').tabId });
        await ask({ type: 'click', target: { x: 50, y: 30 } });
        await until('the agent\'s click in the web', () => pictureIs('white'));
        await until('the agent sign', () => web(`!!${tabElement('hidden')}?.closest('[aria-description]') || !!document.querySelector('#viewer [aria-description]')`));
        await shoot('4-agent');
        const quiet = await ask({ type: 'observe' });
        assert.equal(quiet.userActiveMs, undefined, 'watching does not take over');
        await pressPage(50, 30, size.w, size.h);
        await until('the user\'s click beside the agent', () => pictureIs('red'));
        assert.equal(typeof (await ask({ type: 'observe' })).userActiveMs, 'number', 'a click takes over');
        agent.end('lease');
        await pause(300);
        await pressPage(50, 30, size.w, size.h);
        await until('a click after the agent left', () => pictureIs('white'));
        report('agent and viewer in one tab', { clicks: await inPage('hidden', 'clicks') });

        await pressElement(`document.querySelector('#viewer [aria-label="New tab"]')`);
        await until('an empty address', async () => (await address()) === '');
        await pressElement('document.querySelector("#viewer input")');
        await type(`${base}/opened?stay`);
        await enter();
        await until('the new tab in the app', () => tabOf('opened'));
        await until('the new page', async () => (await address())?.includes('/opened') && (await pictureIs('white')));
        assert.equal(views.state().selectedId, shownId);
        await until('its title', async () => (await strip()).includes('opened'));
        report('address opens a tab in the app without selecting it');

        const opened = await inPage('opened', '[innerWidth,innerHeight]');
        await pressPage(50, 30, ...opened);
        await until('the red new page', () => pictureIs('red'));
        const closeButton = name => `${tabElement(name)}?.parentElement.querySelector('[aria-label="Close ${name}"]') ?? document.querySelector('#viewer [aria-label="Close ${name}"]')`;
        await pressElement(closeButton('opened'));
        await until('the note', async () => (await web('document.body.innerText')).includes('asked to stay open'));
        assert.ok(tabOf('opened'), 'a page that asks to stay is not closed');
        await shoot('5-stays');
        await until('the picture at the size of the page', () => web(`(()=>{const i=document.querySelector('#viewer img[src^="blob:"]');return i&&Math.abs(i.naturalWidth/i.naturalHeight-${opened[0] / opened[1]})<.02})()`));
        await pressPage(50, 30, ...opened);
        await until('the page goes on after a refused close', () => pictureIs('white'));
        // The page asks to stay here too. The question must not come up in the app, where it would stop everything.
        await pressElement('document.querySelector("#viewer input")');
        await web('document.querySelector("#viewer input").select()');
        await type(`${base}/leaves`);
        await enter();
        await until('its next page', async () => (await strip()).includes('leaves'));
        await pressElement(closeButton('leaves'));
        await until('the tab gone in the app', () => !tabOf('leaves'));
        await until('the tab gone in the web', async () => (await strip()).length === 3);
        report('close, refused and done');

        await pressElement(tabElement('shown'));
        await until('the shown page again', async () => (await address()) === `${base}/shown` && web('!!document.querySelector(\'#viewer img[src^="blob:"]\')'));
        await inPage('shown', 'addEventListener("beforeunload",e=>e.preventDefault());void(window.before=true)');
        await pause(500);
        await pressPage(50, 30, 700, 500);
        await until('the reload button', () => web(`(()=>{const b=document.querySelector('#viewer [aria-label^="Reload"]');return !!b&&!b.disabled})()`));
        await pressElement(`document.querySelector('#viewer [aria-label^="Reload"]')`);
        await until('the page reloaded in the app', async () => (await inPage('shown', '!window.before&&clicks===0')) === true);
        report('reload from the web, on a page that asks to stay');

        await pressElement(tabElement('Local page'));
        await until('local page', async () => (await text()).includes('cannot be opened from here'));
        await pressElement(tabElement('hidden'));
        await until('back to a page', async () => (await address()) === `${base}/hidden` && web('!!document.querySelector(\'#viewer img[src^="blob:"]\')'));
        report('local page');

        const live = () => web('streams.filter(stream => stream.readyState === 1).length');
        const streamCount = () => web('streams.length');
        await until('one stream', async () => (await live()) === 1);
        const beforeRenewal = await streamCount();
        await web('renewToken()');
        await pause(1500);
        assert.deepEqual([await live(), await streamCount()], [1, beforeRenewal], 'a renewed token leaves the stream alone');
        report('a renewed sign-in leaves the picture alone');

        // Nobody presses Retry from here on.
        const comesBack = async what => {
            await until(`the page again after ${what}`, async () => (await streamCount()) > streamsBefore && (await live()) === 1 && (await address()) === `${base}/hidden` && web('!!document.querySelector(\'#viewer img[src^="blob:"]\')'));
            assert.ok(!(await text()).includes('Retry'), 'nothing to press');
        };
        let streamsBefore = await streamCount();
        const cut = Date.now();
        await web('streams.at(-1).close()');
        await comesBack('a cut stream');
        const cutMs = Date.now() - cut;

        // Faster than the web looks: the session ends while the tab stays.
        streamsBefore = await streamCount();
        const away = Date.now();
        client.close();
        client.setDaemon(info.daemon);
        await comesBack('the app was away');
        const awayMs = Date.now() - away;
        await shoot('6-reconnected');
        const clicks = await inPage('hidden', 'clicks');
        // The panel takes no input while the page still has another size.
        await until('the size of the panel again', async () => (await inPage('hidden', 'innerWidth')) === size.w);
        await pause(400);
        const now = await inPage('hidden', '[innerWidth,innerHeight]');
        await pressPage(50, 30, ...now);
        await until('a click after the connection came back', async () => (await inPage('hidden', 'clicks')) === clicks + 1);
        report('comes back by itself', { cutMs, awayMs });

        client.close();
        await until('closed again', async () => (await text()).includes('Clowdy is not open'));
        const attached = tabs().filter(tab => tab.url).map(tab => views.desktopTab(info.projectId, tab.tabId).contents.debugger.isAttached());
        assert.deepEqual(attached, [false, false], 'nothing stays attached');
        views.execute({ type: 'select', id: tabOf('hidden').tabId });
        // With the display off a page nobody watches takes its new size only once it is drawn, as when the display comes on.
        views.desktopTab(info.projectId, tabOf('hidden').tabId).contents.setBackgroundThrottling(false);
        await until('the size of the app for a tab the web had', async () => (await inPage('hidden', '[innerWidth,innerHeight].join("x")')) === before);
        report('app closed says so, nothing stays attached');
        report('viewer console errors', problems.filter(message => !/Focusable|act\(/.test(message)).slice(0, 5));
        console.log('ALL CHECKS PASSED');
        app.exit(0);
    } catch (error) {
        await shoot('failed').catch(() => undefined);
        console.error('CHECK FAILED:', error, '\nThe web shows:', await text().catch(() => ''), problems.slice(0, 8));
        for (const tab of tabs().filter(tab => tab.url)) {
            const { contents } = views.desktopTab(info.projectId, tab.tabId);
            console.error(tab.url, contents.debugger.isAttached(), await contents.executeJavaScript('[clicks,innerWidth,innerHeight]').catch(String));
        }
        console.error('address', await address().catch(String), traffic.slice(-25).join('\n'));
        console.log(`CHECK FAILED: ${error.message}`);
        app.exit(1);
    }
}).catch(error => {
    console.error(error);
    console.log(`CHECK FAILED: ${error.message}`);
    app.exit(1);
});
