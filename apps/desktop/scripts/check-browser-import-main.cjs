const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { app, BaseWindow, session, WebContentsView } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
const phase = process.env.CLOWDY_BROWSER_CHECK_PHASE;
if (!root || !['import', 'verify'].includes(phase)) throw new Error('Browser import check needs an isolated directory');
app.setPath('userData', path.join(root, 'user'));
app.on('window-all-closed', () => undefined);

async function close(contents) {
    if (!contents.isDestroyed())
        await new Promise(resolve => {
            contents.once('destroyed', resolve);
            contents.close();
        });
}

async function inertView(browserSession, origin = 'http://safe.example') {
    const host = new BaseWindow({ show: false, width: 200, height: 200 });
    const view = new WebContentsView({ webPreferences: { session: browserSession, sandbox: true, javascript: false } });
    host.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 200, height: 200 });
    view.webContents.once('destroyed', () => {
        if (!host.isDestroyed()) host.close();
    });
    await view.webContents.loadURL('about:blank');
    const debuggerSession = view.webContents.debugger;
    debuggerSession.attach('1.3');
    debuggerSession.on('message', (_event, method, params) => {
        if (method === 'Fetch.requestPaused')
            void debuggerSession.sendCommand('Fetch.fulfillRequest', {
                requestId: params.requestId,
                responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
                body: Buffer.from('<!doctype html>').toString('base64'),
            });
    });
    await debuggerSession.sendCommand('Network.enable');
    await debuggerSession.sendCommand('Network.setBypassServiceWorker', { bypass: true });
    await debuggerSession.sendCommand('Network.setCacheDisabled', { cacheDisabled: true });
    await debuggerSession.sendCommand('Runtime.enable');
    await debuggerSession.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await view.webContents.loadURL(`${origin}/`);
    return view;
}

async function evaluate(view, expression) {
    const outcome = await view.webContents.debugger.sendCommand('Runtime.evaluate', {
        expression,
        returnByValue: true,
    });
    if (outcome.exceptionDetails) throw new Error('Storage evaluation failed');
    return outcome.result.value;
}

(async () => {
    await fs.mkdir(path.join(root, 'user'), { recursive: true });
    await app.whenReady();
    const {
        BrowserSessionGate,
        BrowserImportService,
        configureSnapshotDirectory,
        importFirefoxStorage,
        readChromiumStorage,
        writeSiteStorage,
    } = require(path.join(root, 'import.cjs'));
    const browserSession = session.fromPartition('persist:browser-check');
    let connections = 0;
    const proxy = net.createServer(socket => {
        connections++;
        socket.destroy();
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    await browserSession.setProxy({
        mode: 'fixed_servers',
        proxyRules: `http=127.0.0.1:${address.port};https=127.0.0.1:${address.port}`,
        proxyBypassRules: '<-loopback>',
    });
    const gate = new BrowserSessionGate(browserSession);
    app.on('web-contents-created', (_event, contents) => gate.observe(contents));

    if (phase === 'import') {
        const sourceRoot = path.join(root, 'source');
        const firefox = path.join(sourceRoot, 'Library', 'Application Support', 'Firefox');
        const profile = path.join(firefox, 'Profiles', 'fixture');
        const storage = path.join(profile, 'storage', 'default', 'http+++safe.example', 'ls');
        await fs.mkdir(storage, { recursive: true });
        await fs.writeFile(
            path.join(firefox, 'profiles.ini'),
            '[Profile0]\nName=Fixture\nIsRelative=1\nPath=Profiles/fixture\n'
        );
        const cookies = new DatabaseSync(path.join(profile, 'cookies.sqlite'));
        cookies.exec(
            "pragma user_version=16; create table moz_cookies (host text,name text,value text,path text,expiry integer,isSecure integer,isHttpOnly integer,sameSite integer,originAttributes text); insert into moz_cookies values ('.example.com','session','fixture','/',4102444800000,1,1,1,''); insert into moz_cookies values ('.example.com','container','skip','/',4102444800000,1,1,1,'^userContextId=1');"
        );
        cookies.close();
        const database = new DatabaseSync(path.join(storage, 'data.sqlite'));
        database.exec(
            "pragma user_version=80; create table database (origin text); insert into database values ('http://safe.example'); create table data (key text,utf16_length integer,conversion_type integer,compression_type integer,value blob);"
        );
        const insert = database.prepare('insert into data values (?,?,?,?,?)');
        insert.run('existing', 3, 1, 0, Buffer.from('old'));
        insert.run('compressed', 5, 1, 1, Buffer.from([5, 16, 104, 101, 108, 108, 111]));
        insert.run('surrogate', 1, 0, 0, Buffer.from([0, 0xd8]));
        insert.run('empty', 0, 1, 0, '');
        database.close();
        const collision = path.join(profile, 'storage', 'default', 'http+++test+8080', 'ls');
        await fs.mkdir(collision, { recursive: true });
        const ambiguous = new DatabaseSync(path.join(collision, 'data.sqlite'));
        ambiguous.exec(
            "pragma user_version=80; create table database (origin text); insert into database values ('http://test:8080'); create table data (key text,utf16_length integer,conversion_type integer,compression_type integer,value blob); insert into data values ('token',3,1,0,x'6f6c64');"
        );
        ambiguous.close();
        const cache = path.join(root, 'snapshots');
        await configureSnapshotDirectory(cache);
        const service = new BrowserImportService(browserSession, {
            home: sourceRoot,
            platform: 'darwin',
            siteStorage: async source => {
                const lease = gate.acquire();
                if (!lease) return { status: 'closeTabs', imported: 0, skipped: 0, skippedOrigins: 0 };
                try {
                    const result = await importFirefoxStorage(
                        source,
                        cache,
                        browserSession,
                        lease.createView,
                        lease.signal
                    );
                    if (!(await lease.release())) result.status = 'failed';
                    return result;
                } catch (error) {
                    await lease.release();
                    throw error;
                }
            },
        });
        const profileId = (await service.list()).find(item => item.browser === 'Firefox').id;
        const seed = await inertView(browserSession);
        assert.equal(await evaluate(seed, "localStorage.setItem('existing','newer'); 'ok'"), 'ok');
        const blocked = await service.import(profileId);
        assert.equal(blocked.siteStorage.status, 'closeTabs');
        await close(seed.webContents);
        const result = await service.import(profileId);
        assert.deepEqual(result, {
            ok: true,
            imported: 1,
            skipped: 1,
            siteStorage: { status: 'complete', imported: 3, skipped: 1, skippedOrigins: 1 },
        });
        assert.deepEqual(await fs.readdir(cache), []);
        // Chromium reads a synthetic, disposable copy of its own LevelDB data through inert pages.
        const chromeProfile = path.join(root, 'chrome-profile');
        await fs.mkdir(chromeProfile, { recursive: true });
        const chromeSession = session.fromPath(chromeProfile, { cache: false });
        const chromeOrigin = `http://127.0.0.1:${address.port}`;
        const chromeSeed = await inertView(chromeSession, chromeOrigin);
        await evaluate(
            chromeSeed,
            "localStorage.setItem('chrome-surrogate',String.fromCharCode(55296)); localStorage.setItem('deleted','old'); localStorage.removeItem('deleted'); 'ok'"
        );
        await close(chromeSeed.webContents);
        chromeSession.flushStorageData();
        const history = new DatabaseSync(path.join(chromeProfile, 'History'));
        history.exec('create table urls (url text, last_visit_time integer)');
        history.prepare('insert into urls values (?, 1)').run(`${chromeOrigin}/private-path?secret=fixture`);
        history.close();
        const sourceBefore = await fs.readFile(path.join(chromeProfile, 'History'));
        const chromeData = await readChromiumStorage(chromeProfile, cache, new AbortController().signal);
        assert.equal(chromeData.ok, true);
        assert.deepEqual(chromeData.origins, [
            { origin: chromeOrigin, entries: [['chrome-surrogate', '\ud800']], skipped: 0 },
        ]);
        assert.deepEqual(await fs.readFile(path.join(chromeProfile, 'History')), sourceBefore);
        const sqliteOnly = path.join(root, 'sqlite-only-profile');
        await fs.mkdir(path.join(sqliteOnly, 'Local Storage'), { recursive: true });
        await fs.copyFile(path.join(chromeProfile, 'History'), path.join(sqliteOnly, 'History'));
        await fs.writeFile(path.join(sqliteOnly, 'Local Storage', 'LocalStorage'), 'synthetic SQLite-only profile');
        const unsupported = await readChromiumStorage(sqliteOnly, cache, new AbortController().signal);
        assert.equal(unsupported.ok, false);
        const chromeLease = gate.acquire();
        assert(chromeLease);
        const chromeResult = await writeSiteStorage(
            chromeData,
            browserSession,
            chromeLease.createView,
            chromeLease.signal
        );
        assert.equal(await chromeLease.release(), true);
        assert.deepEqual(chromeResult, { status: 'complete', imported: 1, skipped: 0, skippedOrigins: 0 });
        const chromeVerify = await inertView(browserSession, chromeOrigin);
        assert.equal(await evaluate(chromeVerify, "localStorage.getItem('chrome-surrogate').charCodeAt(0)"), 0xd800);
        assert.equal(await evaluate(chromeVerify, "localStorage.getItem('deleted')"), null);
        await close(chromeVerify.webContents);
        assert.deepEqual(await fs.readdir(cache), []);
        // An interrupted worker can leave a private snapshot; remove it before returning.
        const stale = path.join(cache, 'snapshot-interrupted');
        await fs.mkdir(stale);
        await fs.writeFile(path.join(stale, 'data.sqlite'), 'synthetic fixture');
        const abort = new AbortController();
        abort.abort();
        const interrupted = await importFirefoxStorage(
            profile,
            cache,
            browserSession,
            () => {
                throw new Error('An aborted import must not create a browser view');
            },
            abort.signal
        );
        assert.equal(interrupted.status, 'failed');
        assert.deepEqual(await fs.readdir(cache), []);
        // A concurrent page must abort import and remain blocked until both contents are gone.
        const lease = gate.acquire();
        assert(lease);
        const allowed = lease.createView();
        let rogue;
        try {
            rogue = new WebContentsView({ webPreferences: { session: browserSession, sandbox: true } });
        } catch {
            // Electron may reject construction when the gate synchronously closes it.
        }
        assert.equal(lease.signal.aborted, true);
        const released = lease.release();
        if (rogue && !rogue.webContents.isDestroyed()) await close(rogue.webContents);
        await close(allowed.webContents);
        assert.equal(await released, true);
        assert.equal(gate.busy, false);
        browserSession.flushStorageData();
    } else {
        const cookie = await browserSession.cookies.get({ url: 'https://example.com/', name: 'session' });
        assert.equal(cookie.length, 1);
        assert.equal(cookie[0].value, 'fixture');
        const view = await inertView(browserSession);
        const values = await evaluate(
            view,
            "JSON.stringify({existing:localStorage.getItem('existing'),compressed:localStorage.getItem('compressed'),surrogate:localStorage.getItem('surrogate').charCodeAt(0),empty:localStorage.getItem('empty')})"
        );
        assert.deepEqual(JSON.parse(values), { existing: 'newer', compressed: 'hello', surrogate: 0xd800, empty: '' });
        await close(view.webContents);
    }
    assert.equal(connections, 0);
    await new Promise(resolve => proxy.close(resolve));
    console.log(`Browser import ${phase} check passed`);
    app.quit();
})().catch(error => {
    console.error(error);
    app.exit(1);
});
