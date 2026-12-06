const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, dialog, session } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
if (!root) throw new Error('Browser check needs its isolated directory');
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Polls until `done()` is true, so a slow machine fails with a message instead of racing a fixed sleep. */
async function waitFor(done, message, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!done()) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
        await pause(25);
    }
}

/**
 * What the empty-tab card of the preview servers relies on. The card is drawn over an `about:blank` tab and marks itself `data-browser-page-overlay`, so the renderer
 * reports `bounds: null` and the native view hides under it (a native view sits above any DOM). A server then opens in that tab (`navigate`) or beside it (`new` with
 * an address), and the page must come back, visible and sized, with the empty tab left as it was. The renderer sends the same commands in the same order.
 */
async function checkEmptyTab(base, requests, BrowserViews) {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const browser = new BrowserViews(window, session.fromPartition('browser-empty-tab-check'), () => undefined);
    const bounds = { x: 10, y: 20, width: 400, height: 300 };
    const count = url => requests.filter(item => item === url).length;
    // Runs a command that makes a tab and returns that tab's id, container and contents, found as the child the window gained.
    const open = command => {
        const known = new Set(window.contentView.children);
        const { selectedId } = browser.execute(command);
        const container = window.contentView.children.find(child => !known.has(child));
        assert(container, `${command.type} made no tab of its own`);
        const view = container.children[0].children[0];
        return { id: selectedId, container, view, contents: view.webContents };
    };
    const tabOf = id => browser.state().tabs.find(tab => tab.id === id);
    const loaded = (tab, url) => tab.contents.getURL() === url && !tab.contents.isLoading();
    requests.length = 0;

    browser.execute({ type: 'space', space: 'check-space' });
    browser.execute({ type: 'bounds', bounds });

    // 1. An empty tab shows until the card covers it, and hides while the card reports no bounds.
    const empty = open({ type: 'new' });
    const fresh = tabOf(empty.id);
    assert.equal(browser.state().tabs.length, 1);
    assert.equal(browser.state().selectedId, empty.id);
    // What the renderer reads to mount the card: the empty address, no error, and no agent control.
    assert.equal(fresh?.url, 'about:blank');
    assert.equal(fresh?.error, null);
    assert.equal(fresh?.control, undefined);
    await waitFor(() => loaded(empty, 'about:blank'), 'the empty tab did not settle on about:blank');
    assert.equal(empty.container.getVisible(), true);
    browser.execute({ type: 'bounds', bounds: null });
    assert.equal(empty.container.getVisible(), false);
    assert.equal(tabOf(empty.id)?.url, 'about:blank');

    // 2. A server opened in the empty tab (`navigate`) keeps its tab and selection, loads while hidden, and shows again with real bounds.
    const first = `${base}/server-a`;
    const navigated = browser.execute({ type: 'navigate', url: first });
    assert.equal(navigated.tabs.length, 1);
    assert.equal(navigated.selectedId, empty.id);
    await waitFor(() => loaded(empty, first), 'the empty tab did not load the server');
    assert.equal(count('/server-a'), 1);
    assert.equal(empty.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds });
    assert.equal(empty.container.getVisible(), true);
    assert.deepEqual(empty.container.getBounds(), bounds);
    assert.deepEqual(empty.view.getBounds(), { x: 0, y: 12, width: 400, height: 300 });
    assert.deepEqual(await empty.contents.executeJavaScript('[document.title, innerWidth, innerHeight]'), [
        'Fixture',
        400,
        300,
    ]);
    await waitFor(() => tabOf(empty.id)?.title === 'Fixture', 'the loaded server has no title in the state');
    assert.equal(tabOf(empty.id)?.url, first);

    // 3. A server opened beside an empty tab (`new` with an address) leaves it alone and selects the new tab.
    const blank = open({ type: 'new' });
    assert.equal(browser.state().selectedId, blank.id);
    assert.equal(blank.container.getVisible(), true);
    assert.equal(empty.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds: null });
    assert.equal(blank.container.getVisible(), false);
    await waitFor(() => loaded(blank, 'about:blank'), 'the second empty tab did not settle on about:blank');
    const second = `${base}/server-b`;
    const beside = open({ type: 'new', url: second });
    assert.deepEqual(
        browser.state().tabs.map(tab => tab.id),
        [empty.id, blank.id, beside.id]
    );
    assert.equal(browser.state().selectedId, beside.id);
    await waitFor(() => loaded(beside, second), 'the new tab did not load the server');
    assert.equal(count('/server-b'), 1);
    // Still empty: not navigated, not loading, no history, not closed, and nothing was requested for it.
    assert.equal(blank.contents.isDestroyed(), false);
    assert.equal(blank.contents.getURL(), 'about:blank');
    assert.equal(blank.contents.isLoading(), false);
    assert.equal(blank.contents.navigationHistory.canGoBack(), false);
    assert.equal(tabOf(blank.id)?.url, 'about:blank');
    assert.equal(count('/server-a'), 1);
    // The new tab shows (after the card went, the renderer sent bounds again) and the empty ones stay hidden.
    assert.equal(beside.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds });
    assert.equal(beside.container.getVisible(), true);
    assert.equal(blank.container.getVisible(), false);
    assert.equal(empty.container.getVisible(), false);
    assert.deepEqual(await beside.contents.executeJavaScript('[innerWidth, innerHeight]'), [400, 300]);

    // 4. The card belongs to the tab: selecting the empty one again brings its (hidden under the card) page back, and closing the server tab returns to it.
    browser.execute({ type: 'select', id: blank.id });
    assert.equal(browser.state().selectedId, blank.id);
    assert.equal(blank.container.getVisible(), true);
    assert.equal(beside.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds: null });
    assert.equal(blank.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds });
    browser.execute({ type: 'select', id: beside.id });
    browser.execute({ type: 'close', id: beside.id });
    await waitFor(() => beside.contents.isDestroyed(), 'the server tab did not close');
    assert.deepEqual(
        browser.state().tabs.map(tab => tab.id),
        [empty.id, blank.id]
    );
    assert.equal(browser.state().selectedId, blank.id);
    assert.equal(blank.container.getVisible(), true);
    assert.equal(tabOf(blank.id)?.url, 'about:blank');

    // 5. A tab the agent controls reports it, which keeps the card off it, and only that tab does.
    browser.agentState = id => (id === blank.id ? { phase: 'active' } : undefined);
    assert.equal(tabOf(blank.id)?.control?.phase, 'active');
    assert.equal(tabOf(empty.id)?.control, undefined);
    browser.agentState = undefined;
    assert.equal(tabOf(blank.id)?.control, undefined);

    // 6. Another space has its own tabs and keeps this space's empty tab as it was; a `navigate` with no tab opens one in the space it is for.
    browser.execute({ type: 'space', space: 'check-other' });
    assert.deepEqual(browser.state().tabs, []);
    assert.equal(browser.state().selectedId, null);
    assert.equal(blank.container.getVisible(), false);
    const other = `${base}/other`;
    const opened = open({ type: 'navigate', url: other });
    assert.deepEqual(
        browser.state().tabs.map(tab => tab.id),
        [opened.id]
    );
    await waitFor(() => loaded(opened, other), 'the navigate with no tab did not load');
    browser.execute({ type: 'space', space: 'check-space' });
    assert.deepEqual(
        browser.state().tabs.map(tab => tab.id),
        [empty.id, blank.id]
    );
    assert.equal(browser.state().selectedId, blank.id);
    assert.equal(blank.container.getVisible(), true);
    assert.equal(opened.container.getVisible(), false);
    assert.equal(blank.contents.getURL(), 'about:blank');

    assert.equal(await browser.closeAll(), true);
    assert.equal(blank.contents.isDestroyed(), true);
    browser.dispose();
    window.destroy();
}

app.whenReady()
    .then(async () => {
        const { BrowserViews } = require(path.join(root, 'browser.cjs'));
        const requests = [];
        const server = http.createServer((request, response) => {
            requests.push(request.url);
            if (request.url === '/favicon.png') {
                response.setHeader('Content-Type', 'image/png');
                response.end(
                    Buffer.from(
                        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2QAAAABJRU5ErkJggg==',
                        'base64'
                    )
                );
            } else {
                response.end('<title>Fixture</title><link rel="icon" href="/favicon.png"><p>Test page</p>');
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Fixture server did not start');
        const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
        const browser = new BrowserViews(window, session.fromPartition('browser-check'), () => undefined);
        // Tabs belong to the space (project) the window shows, and `new` is refused until one is shown.
        browser.execute({ type: 'space', space: 'check-space' });
        browser.execute({ type: 'bounds', bounds: { x: 10, y: 20, width: 400, height: 300 } });
        const first = browser.execute({ type: 'new', url: `http://127.0.0.1:${address.port}/` }).selectedId;
        await new Promise(resolve => setTimeout(resolve, 300));
        const second = browser.execute({ type: 'new', url: `http://127.0.0.1:${address.port}/` }).selectedId;
        await new Promise(resolve => setTimeout(resolve, 300));
        const [firstContainer, secondContainer] = window.contentView.children;
        const firstView = firstContainer.children[0].children[0];
        const secondView = secondContainer.children[0].children[0];
        assert.equal(firstContainer.getVisible(), false);
        assert.equal(secondContainer.getVisible(), true);
        browser.execute({ type: 'select', id: first });
        assert.equal(firstContainer.getVisible(), true);
        assert.equal(secondContainer.getVisible(), false);
        browser.execute({ type: 'bounds', bounds: null });
        assert.equal(firstContainer.getVisible(), false);
        browser.execute({ type: 'bounds', bounds: { x: 20, y: 30, width: 250, height: 200 } });
        assert.deepEqual(firstContainer.getBounds(), { x: 20, y: 30, width: 250, height: 200 });
        assert.deepEqual(firstContainer.children[0].getBounds(), { x: 0, y: -12, width: 250, height: 212 });
        assert.deepEqual(firstView.getBounds(), { x: 0, y: 12, width: 250, height: 200 });
        assert.deepEqual(await firstView.webContents.executeJavaScript('[innerWidth, innerHeight]'), [250, 200]);
        const contents = firstView.webContents;
        const deadline = Date.now() + 5000;
        while (!browser.state().tabs.find(tab => tab.id === first)?.favicon && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const icon = browser.state().tabs.find(tab => tab.id === first)?.favicon;
        assert(icon?.startsWith('data:image/png;base64,'));
        const loaded = new Promise(resolve => contents.once('did-stop-loading', resolve));
        browser.execute({ type: 'reload' });
        await loaded;
        assert.equal(browser.state().tabs.find(tab => tab.id === first)?.favicon, icon);
        await contents.executeJavaScript(
            "window.onbeforeunload = event => { event.preventDefault(); event.returnValue = ''; }; document.body.click()",
            true
        );
        let prompts = 0;
        dialog.showMessageBoxSync = () => {
            prompts++;
            return 0;
        };
        browser.execute({ type: 'close', id: first });
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(prompts, 1);
        assert.equal(contents.isDestroyed(), false);
        assert.equal(browser.state().tabs.length, 2);
        dialog.showMessageBoxSync = () => {
            prompts++;
            return 1;
        };
        browser.execute({ type: 'close', id: first });
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(prompts, 2);
        assert.equal(contents.isDestroyed(), true);
        assert.equal(browser.state().tabs.length, 1);
        assert.equal(browser.state().selectedId, second);
        const remaining = secondView.webContents;
        await remaining.executeJavaScript(
            "window.onbeforeunload = event => { event.preventDefault(); event.returnValue = ''; }; document.body.click()",
            true
        );
        dialog.showMessageBoxSync = () => 0;
        assert.equal(await browser.closeAll(), false);
        assert.equal(remaining.isDestroyed(), false);
        assert.equal(browser.state().tabs.length, 1);
        dialog.showMessageBoxSync = () => 1;
        assert.equal(await browser.closeAll(), true);
        assert.equal(remaining.isDestroyed(), true);
        assert.equal(browser.state().tabs.length, 0);
        browser.dispose();
        window.destroy();
        requests.length = 0;
        const restoredWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
        const restored = new BrowserViews(
            restoredWindow,
            session.fromPartition('browser-restore-check'),
            () => undefined
        );
        restored.restore({
            tabs: [
                { url: `http://127.0.0.1:${address.port}/background`, title: 'Background' },
                { url: `http://127.0.0.1:${address.port}/selected`, title: 'Selected' },
            ],
            // A session saved before spaces were kept: its tabs have none, and the first space shown takes them.
            selected: { '': 1 },
        });
        restored.execute({ type: 'space', space: 'check-space' });
        await new Promise(resolve => setTimeout(resolve, 300));
        assert(requests.includes('/selected'));
        assert(!requests.includes('/background'));
        assert.equal(restored.state().tabs[0].title, 'Background');
        assert.equal(restored.state().tabs[0].url, `http://127.0.0.1:${address.port}/background`);
        restored.execute({ type: 'select', id: restored.state().tabs[0].id });
        await new Promise(resolve => setTimeout(resolve, 300));
        assert(requests.includes('/background'));
        assert.equal(await restored.closeAll(), true);
        restored.dispose();
        restoredWindow.destroy();
        await checkEmptyTab(`http://127.0.0.1:${address.port}`, requests, BrowserViews);
        server.close();
        console.log('Browser native check passed');
        app.exit(0);
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
