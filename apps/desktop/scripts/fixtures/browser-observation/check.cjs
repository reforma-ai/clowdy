const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
process.on('uncaughtException', error => { console.error(error); process.exit(1); });
process.on('unhandledRejection', error => { console.error(error); process.exit(1); });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'clowdy-ax-')));
app.setActivationPolicy('accessory');
const { BrowserSnapshot } = require(process.argv[2]);
const html = `<!doctype html><title>Fixture</title><button id="menu" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); document.querySelector('#nav').hidden=false">Menu</button><nav id="nav" hidden><a href="/pricing">Pricing</a><a href="/faq">FAQ</a></nav><input aria-label="Secret" type="password" value="not-for-output"><iframe src="/frame"></iframe><iframe src="http://localhost:PORT/frame"></iframe><div onclick="void 0">Custom</div><div style="margin-top:3000px"><button>Below fold</button></div>`;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/' && url.pathname !== '/frame') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(url.pathname === '/' ? html.replace('PORT', String(server.address().port)) : '<button>Frame action</button><button style="position:absolute;top:1000px">Outside frame viewport</button><script>onmessage = event => { if (event.data === "scroll-down") { scrollTo(0, 900); event.source.postMessage({ y: scrollY }, "*"); } if (event.data === "scroll-up") scrollTo(0, 0); }</script>');
});
app.whenReady().then(() => server.listen(0, '127.0.0.1', async () => {
    const window = new BrowserWindow({ x: -20000, y: -20000, width: 1280, height: 800, show: false, opacity: 0, webPreferences: { backgroundThrottling: false } });
    window.setIgnoreMouseEvents(true); window.showInactive();
    const contents = window.webContents; contents.debugger.attach('1.3');
    let records = [];
    let record = true;
    const send = async (method, params, session) => {
        const index = records.length;
        if (record) records.push({ method });
        const result = await contents.debugger.sendCommand(method, params, session);
        if (record) records[index].result = result;
        return result;
    };
    const snapshot = new BrowserSnapshot();
    contents.on('did-start-navigation', (_event, _url, inPlace, main) => { if (main && !inPlace) snapshot.navigation(); });
    await contents.loadURL(`http://127.0.0.1:${server.address().port}/`);
    const first = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    const initialRecording = records; records = []; record = false;
    console.log('FIRST\n' + first);
    assert(!first.includes('not-for-output'));
    assert(first.includes('Menu'));
    assert.equal((first.match(/button \"Frame action\"/g) || []).length, 2);
    assert(!snapshot.find({ text: 'not-for-output' }).includes('not-for-output'));
    assert(!first.includes('Below fold'));
    assert(!first.includes('Outside frame viewport'));
    const full = await snapshot.observe(send, contents.getTitle(), contents.getURL(), 'full', true);
    assert(full.includes('Outside frame viewport'));
    const frameScrolls = await contents.executeJavaScript(`new Promise(resolve => {
        const values = [];
        addEventListener('message', function receive(event) {
            if (typeof event.data?.y !== 'number') return;
            values.push(event.data.y);
            if (values.length === 2) { removeEventListener('message', receive); resolve(values); }
        });
        document.querySelectorAll('iframe').forEach(frame => frame.contentWindow.postMessage('scroll-down', '*'));
        setTimeout(() => resolve(values), 2000);
    })`);
    assert.equal(frameScrolls.length, 2);
    assert(frameScrolls.every(y => y > 0));
    const scrolled = await snapshot.observe(send, contents.getTitle(), contents.getURL(), 'viewport', true);
    assert.equal((scrolled.match(/button \"Outside frame viewport\"/g) || []).length, 2);
    await contents.executeJavaScript("Promise.all([...document.querySelectorAll('iframe')].map(frame => frame.contentWindow.postMessage('scroll-up', '*'))).then(() => new Promise(resolve => setTimeout(resolve, 100)))");
    await snapshot.observe(send, contents.getTitle(), contents.getURL(), 'viewport', true);
    assert(first.includes('clickable') && first.includes('Custom'));
    const fixtureInner = await contents.executeJavaScript('document.body.innerText.length');
    console.log('MEASURE', JSON.stringify({ url: 'fixture', inner: fixtureInner, observed: first.length, lines: first.split('\n').length }));
    records = []; record = true;
    await contents.executeJavaScript("document.querySelector('#menu').click()");
    const diff = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    const menuRecording = records; record = false;
    if (process.env.RECORD_AX) fs.writeFileSync(path.join(__dirname, 'recorded.json'), JSON.stringify({ initialRecording, menuRecording }, null, 2));
    console.log('DIFF\n' + diff);
    assert(diff.includes('expanded') && diff.includes('Pricing'));
    const price = Number(diff.match(/(\d+) link "Pricing"/)[1]);
    await contents.executeJavaScript("document.querySelector('#nav').hidden=true");
    const closed = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    assert(closed.includes('- removed'));
    await contents.executeJavaScript("document.querySelector('#nav').hidden=false");
    const reopened = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    assert(reopened.includes(`${price} link "Pricing"`));
    await contents.executeJavaScript("window.savedMenu = document.querySelector('#menu'); window.savedMenu.remove()");
    const removed = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    assert.match(removed, /- removed/);
    await contents.executeJavaScript("document.body.prepend(window.savedMenu)");
    const reinserted = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    assert.match(reinserted, /1 button \(expanded\) \"Menu\"/);
    await contents.executeJavaScript("document.body.prepend(window.savedMenu.cloneNode(true))");
    const cloned = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    assert.match(cloned, /\+ .*\d+ button \(expanded\) \"Menu\"/);
    assert.doesNotMatch(cloned, /\+ 1 button/);
    const oldRef = snapshot.resolve(price);
    const oldGeneration = oldRef.generation;
    await contents.loadURL(`http://127.0.0.1:${server.address().port}/?reload=1`);
    assert.notEqual(oldGeneration, snapshot.generation);
    await assert.rejects(send('DOM.resolveNode', { backendNodeId: oldRef.backendNodeId }));
    assert(snapshot.generation >= 2);
    const second = await snapshot.observe(send, contents.getTitle(), contents.getURL());
    console.log('RELOAD\n' + second);
    for (const url of ['https://example.com/', 'https://reforma.ai/', 'https://docs.python.org/3/library/json.html', 'https://en.wikipedia.org/wiki/Web_browser']) {
        try {
            await Promise.race([contents.loadURL(url), new Promise((_, reject) => setTimeout(() => reject(new Error('load timeout')), 20000))]);
            const text = await snapshot.observe(send, contents.getTitle(), contents.getURL());
            const inner = await contents.executeJavaScript('document.body.innerText.length');
            const fresh = await new BrowserSnapshot().observe(send, contents.getTitle(), contents.getURL());
            console.log('MEASURE', JSON.stringify({ url, inner, observed: text.length, fresh: fresh.length, freshBody: fresh.split('\n').slice(1, -1).join('\n').length, lines: text.split('\n').length }));
        } catch (error) { throw new Error(`Measurement failed for ${url}: ${error.message}`); }
    }
    window.destroy(); server.close(); app.quit();
}));
