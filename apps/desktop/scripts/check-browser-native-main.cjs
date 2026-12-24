const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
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

async function checkLocalImageLink(BrowserViews) {
    const page = path.join(root, 'image links.html');
    const image = path.join(root, 'sample image.svg');
    fs.writeFileSync(page, '<a href="./sample%20image.svg" target="_blank">Open image</a>');
    fs.writeFileSync(
        image,
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>'
    );
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const browser = new BrowserViews(window, session.fromPartition('browser-local-image-check'), () => undefined);
    try {
        browser.execute({ type: 'space', space: 'p' });
        const source = browser.execute({ type: 'new', url: pathToFileURL(page).href }).selectedId;
        const contents = window.contentView.children[0].children[0].children[0].webContents;
        await waitFor(() => contents.getURL() === pathToFileURL(page).href && !contents.isLoading(), 'local HTML');
        await contents.executeJavaScript("document.querySelector('a').click()", true);
        const imageUrl = pathToFileURL(image).href;
        await waitFor(
            () => browser.state().tabs.some(tab => tab.url === imageUrl && !tab.loading && !tab.error),
            'local image opens in a tab'
        );
        const state = browser.state();
        assert.equal(state.tabs.length, 2);
        assert.equal(state.tabs.find(tab => tab.id === source)?.url, pathToFileURL(page).href);
        assert.equal(state.tabs.find(tab => tab.id === state.selectedId)?.url, imageUrl);
        const opened = window.contentView.children[1].children[0].children[0].webContents;
        assert.equal(await opened.executeJavaScript('document.documentElement.localName'), 'svg');
    } finally {
        browser.dispose();
        window.destroy();
    }
}

async function checkReopen(base, BrowserViews) {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const browser = new BrowserViews(window, session.fromPartition('reopen-check'), () => undefined);
    browser.execute({ type: 'space', space: 'p' });
    const first = browser.execute({ type: 'new', url: `${base}/first` }).selectedId;
    const second = browser.execute({ type: 'new', url: `${base}/second` }).selectedId;
    browser.execute({ type: 'close', id: first });
    await waitFor(() => browser.state().tabs.length === 1, 'first close');
    browser.execute({ type: 'close', id: second });
    await waitFor(() => browser.state().tabs.length === 0, 'last close');
    browser.execute({ type: 'space', space: 'q' });
    assert.equal(browser.state().reopenable, false);
    assert.equal(browser.execute({ type: 'reopen', space: 'q' }).tabs.length, 0);
    assert.equal(browser.execute({ type: 'reopen', space: 'p' }).tabs.length, 0);
    browser.execute({ type: 'space', space: 'p' });
    assert.equal(browser.state().reopenable, true);
    let state = browser.execute({ type: 'reopen', space: 'p' });
    assert.equal(state.tabs.length, 1);
    assert(state.tabs[0].url.endsWith('/second'));
    assert.notEqual(state.selectedId, second);
    assert.equal(state.tabs[0].control, undefined);
    state = browser.execute({ type: 'reopen', space: 'p' });
    assert.equal(state.tabs.length, 2);
    assert(state.tabs.find(tab => tab.id === state.selectedId).url.endsWith('/first'));
    assert.equal(browser.execute({ type: 'reopen', space: 'p' }).tabs.length, 2);
    browser.execute({ type: 'close', id: state.selectedId });
    await waitFor(() => browser.state().reopenable === true, 'closed again');
    browser.forgetClosedTabs();
    assert.equal(browser.state().reopenable, false);
    assert.equal(browser.execute({ type: 'reopen', space: 'p' }).tabs.length, 1);
    assert.equal(await browser.closeAll(), true);
    browser.resumeAfterClose();
    assert.equal(browser.execute({ type: 'reopen', space: 'p' }).tabs.length, 0);
    browser.dispose();
    window.destroy();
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
    assert.throws(() =>
        browser.execute({ type: 'revealOrOpen', space: 'check-space', id: blank.id, url: `${base}/stale` })
    );
    assert.deepEqual(browser.state().tabs, []);
    const fallback = browser.execute({
        type: 'revealOrOpen',
        space: 'check-other',
        id: 'missing',
        url: `${base}/fallback`,
    });
    assert.equal(fallback.tabs.length, 1);
    browser.execute({ type: 'close', id: fallback.selectedId });
    await waitFor(() => browser.state().tabs.length === 0, 'fallback tab did not close');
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

/**
 * The page menu: zoom (the levels, their ends, per site, the keys), find in page (counts, steps, what ends a search) and print (the call). The keys are the page's
 * `before-input-event`, driven with the event Electron gives it. The window stays off the screen, so Chromium's own painting of the matches is checked only when
 * CLOWDY_BROWSER_CHECK_PAINT is set (the window then shows, inactive, for a capture).
 */
async function checkPageMenu(base, BrowserViews) {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const browser = new BrowserViews(window, session.fromPartition('persist:browser-page-menu-check'), () => undefined);
    const bounds = { x: 10, y: 20, width: 400, height: 300 };
    const tabOf = id => browser.state().tabs.find(tab => tab.id === id);
    const open = async url => {
        const known = new Set(window.contentView.children);
        const { selectedId } = browser.execute({ type: 'new', url });
        const container = window.contentView.children.find(child => !known.has(child));
        const contents = container.children[0].children[0].webContents;
        await waitFor(() => contents.getURL() === url && !contents.isLoading(), `${url} did not load`);
        return { id: selectedId, contents };
    };
    // The key a page's `before-input-event` hears, with the modifier of this platform (and the other one, which the handler ignores).
    const press = (contents, key, extra = {}) => {
        let prevented = false;
        contents.emit(
            'before-input-event',
            { preventDefault: () => (prevented = true) },
            { type: 'keyDown', key, isAutoRepeat: false, alt: false, shift: false, meta: true, control: true, ...extra }
        );
        return prevented;
    };
    browser.execute({ type: 'space', space: 'page-menu-space' });
    browser.execute({ type: 'bounds', bounds });
    if (process.env.CLOWDY_BROWSER_CHECK_PAINT) window.showInactive();

    // 1. Zoom walks Chrome's levels in and out up to their ends (Electron's own limits of 300% and 50% are not Clowdy's), shows its percent in the state and changes the layout.
    const page = await open(`${base}/find`);
    assert.equal(tabOf(page.id).zoom, 100);
    const viewport = async percent => {
        await pause(100);
        return {
            expected: Math.round(400 / (percent / 100)),
            actual: await page.contents.executeJavaScript('innerWidth'),
        };
    };
    const walk = step => {
        const seen = [];
        for (let index = 0; index < 20; index++) {
            const before = tabOf(page.id).zoom;
            browser.execute({ type: 'zoom', step });
            seen.push(tabOf(page.id).zoom);
            if (tabOf(page.id).zoom === before) break;
        }
        return seen;
    };
    assert.deepEqual(walk('in').slice(0, 9), [110, 125, 150, 175, 200, 250, 300, 400, 500]);
    assert.equal(tabOf(page.id).zoom, 500);
    const high = await viewport(500);
    assert(Math.abs(high.actual - high.expected) <= 1, `at 500% the viewport is ${high.actual}, not ${high.expected}`);
    assert.deepEqual(
        walk('out').slice(0, 16),
        [400, 300, 250, 200, 175, 150, 125, 110, 100, 90, 80, 75, 67, 50, 33, 25]
    );
    assert.equal(tabOf(page.id).zoom, 25);
    const low = await viewport(25);
    assert(Math.abs(low.actual - low.expected) <= 1, `at 25% the viewport is ${low.actual}, not ${low.expected}`);
    browser.execute({ type: 'zoom', step: 'reset' });
    assert.equal(tabOf(page.id).zoom, 100);
    assert.equal(page.contents.getZoomLevel(), 0);

    // 2. A site keeps its zoom across tabs, another site has its own, and a tab that goes to another site shows that site's zoom.
    browser.execute({ type: 'zoom', step: 'in' });
    browser.execute({ type: 'zoom', step: 'in' });
    assert.equal(tabOf(page.id).zoom, 125);
    const sibling = await open(`${base}/find?sibling`);
    assert.equal(tabOf(sibling.id).zoom, 125, 'a second tab of the same site did not keep its zoom');
    const port = new URL(base).port;
    const elsewhere = await open(`http://localhost:${port}/find`);
    assert.equal(tabOf(elsewhere.id).zoom, 100, 'a tab of another site took this site’s zoom');
    browser.execute({ type: 'select', id: sibling.id });
    const gone = new Promise(resolve => sibling.contents.once('did-navigate', resolve));
    browser.execute({ type: 'navigate', url: `http://localhost:${port}/find?moved` });
    await gone;
    assert.equal(tabOf(sibling.id).zoom, 100);
    browser.execute({ type: 'navigate', url: `${base}/find?back` });
    await waitFor(() => tabOf(sibling.id).zoom === 125, 'the tab did not show the zoom of the site it came back to');
    browser.execute({ type: 'zoom', step: 'reset' });
    assert.equal(tabOf(page.id).zoom, 100, 'a reset did not reach the other tab of the site');
    assert.equal(tabOf(sibling.id).zoom, 100);

    // 3. The keys over the page: Cmd/Ctrl with +, = and -, 0, taken from the page (prevented, so the window's own zoom items do not also fire); held down they repeat.
    browser.execute({ type: 'select', id: page.id });
    assert.equal(press(page.contents, '='), true);
    assert.equal(tabOf(page.id).zoom, 110);
    assert.equal(press(page.contents, '+', { shift: true }), true);
    assert.equal(tabOf(page.id).zoom, 125);
    assert.equal(press(page.contents, '=', { isAutoRepeat: true }), true);
    assert.equal(tabOf(page.id).zoom, 150);
    assert.equal(press(page.contents, '-'), true);
    assert.equal(tabOf(page.id).zoom, 125);
    assert.equal(press(page.contents, '0'), true);
    assert.equal(tabOf(page.id).zoom, 100);
    // What is not zoom is left to the page, repeat or not; so is zoom with Alt, or minus with Shift.
    assert.equal(press(page.contents, '-', { shift: true }), false);
    assert.equal(press(page.contents, '=', { alt: true }), false);
    assert.equal(press(page.contents, 'x', { isAutoRepeat: true }), false);
    assert.equal(tabOf(page.id).zoom, 100);
    // With no page selected the commands do nothing and do not throw.
    browser.execute({ type: 'space', space: 'page-menu-empty' });
    assert.equal(browser.state().selectedId, null);
    for (const command of [
        { type: 'zoom', step: 'in' },
        { type: 'openFind' },
        { type: 'find', text: 'x', forward: true, findNext: false },
        { type: 'stopFind' },
        { type: 'print' },
    ])
        browser.execute(command);
    browser.execute({ type: 'space', space: 'page-menu-space' });
    browser.execute({ type: 'select', id: page.id });
    assert.equal(tabOf(page.id).zoom, 100);

    // Chromium answers a find on `found-in-page`; a check goes on from an answer, not from a count it saw before (a stop in the same tick as a find that is
    // still on its way stalls Chromium's search for good, which no key press or click can do).
    let answers = 0;
    page.contents.on('found-in-page', () => answers++);
    const find = async (text, options, done) => {
        const sent = answers;
        browser.execute({ type: 'find', text, forward: true, findNext: false, ...options });
        await waitFor(() => answers > sent && done(tabOf(page.id).find), `no answer to the search for “${text}”`);
        await pause(50);
    };
    const matches = count => state => state.matches === count;

    // 4. Find: the bar is asked for, Chromium counts the matches (case is ignored), and the steps walk them round.
    assert.equal(tabOf(page.id).find, undefined);
    browser.execute({ type: 'openFind' });
    assert.deepEqual(tabOf(page.id).find, { text: '', ordinal: 0, matches: 0, request: 1 });
    browser.execute({ type: 'openFind' });
    assert.equal(tabOf(page.id).find.request, 2, 'asking again did not count');
    await find('needle', {}, matches(3));
    assert.deepEqual(tabOf(page.id).find, { text: 'needle', ordinal: 1, matches: 3, request: 2 });
    const ordinals = [];
    for (const forward of [true, true, true, false, false]) {
        const before = tabOf(page.id).find.ordinal;
        await find('needle', { forward, findNext: true }, state => state.ordinal !== before);
        ordinals.push(tabOf(page.id).find.ordinal);
    }
    assert.deepEqual(ordinals, [2, 3, 1, 3, 2]);
    assert.equal(tabOf(page.id).find.matches, 3);
    // More typing is a new search with its own count; a text with no match says so; an empty text clears.
    await find('needle t', {}, state => state.matches === 2 && state.ordinal === 1);
    await find('zzz', {}, state => state.text === 'zzz' && state.matches === 0);
    assert.equal(tabOf(page.id).find.ordinal, 0);
    await find('needle', {}, matches(3));
    browser.execute({ type: 'find', text: '', forward: true, findNext: false });
    assert.deepEqual(tabOf(page.id).find, { text: '', ordinal: 0, matches: 0, request: 2 });

    // 5. Highlights: Chromium paints the matches (yellow, and the one it is on orange). A capture needs a window on the screen.
    if (process.env.CLOWDY_BROWSER_CHECK_PAINT) {
        await find('needle', {}, matches(3));
        await pause(500);
        const pixels = (await page.contents.capturePage()).toBitmap();
        const seen = new Set();
        for (let index = 0; index < pixels.length; index += 4) {
            const [blue, green, red] = [pixels[index], pixels[index + 1], pixels[index + 2]];
            if (red > 240 && green > 200 && blue < 80) seen.add('yellow');
            if (red > 240 && green > 120 && green < 190 && blue < 100) seen.add('orange');
        }
        assert(seen.has('yellow') && seen.has('orange'), `the matches are not painted on the page (${[...seen]})`);
        console.log(`Find highlights painted on the page: ${[...seen].join(', ')}`);
    } else {
        await find('needle', {}, matches(3));
    }

    // 6. Cmd/Ctrl+F over the page asks for the bar again (and keeps its text); a pop-up has no bar, so the page keeps the key there. With Shift it is not the page's find.
    const before = tabOf(page.id).find.request;
    assert.equal(press(page.contents, 'f'), true);
    assert.equal(tabOf(page.id).find.request, before + 1);
    assert.equal(tabOf(page.id).find.text, 'needle', 'asking for the bar again lost the text');
    assert.equal(press(page.contents, 'f', { shift: true }), false);

    // 7. Closing clears the page and the state; closing a bar that is not open is not an error.
    browser.execute({ type: 'stopFind' });
    assert.equal(tabOf(page.id).find, undefined);
    browser.execute({ type: 'stopFind' });
    await pause(100);
    // The search of the page works again once it was closed and asked for again.
    browser.execute({ type: 'openFind' });
    await find('needle', {}, matches(3));
    assert(tabOf(page.id).find.request > before + 1, 'a bar that was asked for again did not count');

    // 8. A search ends with its tab (another tab chosen, another space), with a navigation and with a reload.
    browser.execute({ type: 'select', id: sibling.id });
    assert.equal(tabOf(page.id).find, undefined, 'a tab that was left kept its search');
    assert.equal(tabOf(sibling.id).find, undefined);
    browser.execute({ type: 'select', id: page.id });
    assert.equal(tabOf(page.id).find, undefined, 'a search came back with its tab');
    browser.execute({ type: 'openFind' });
    await find('needle', {}, matches(3));
    const navigated = new Promise(resolve => page.contents.once('did-navigate', resolve));
    browser.execute({ type: 'navigate', url: `${base}/find?next-page` });
    await navigated;
    assert.equal(tabOf(page.id).find, undefined, 'a search outlived the navigation');
    await waitFor(() => !page.contents.isLoading(), 'the page did not load after the navigation');
    browser.execute({ type: 'openFind' });
    await find('needle', {}, matches(3));
    const reloaded = new Promise(resolve => page.contents.once('did-navigate', resolve));
    browser.execute({ type: 'reload' });
    await reloaded;
    assert.equal(tabOf(page.id).find, undefined, 'a search outlived the reload');
    browser.execute({ type: 'openFind' });
    browser.execute({ type: 'space', space: 'page-menu-empty' });
    browser.execute({ type: 'space', space: 'page-menu-space' });
    assert.equal(tabOf(page.id).find, undefined, 'a search outlived its space');

    // 9. Print is the page's own `print` (a system dialog cannot be answered here): the command and the key each call it once, on the selected page.
    let printed = 0;
    const real = page.contents.print;
    page.contents.print = (options, callback) => {
        printed++;
        assert.equal(typeof callback, 'function');
        assert(options === undefined || options.silent !== true, 'print must show the dialog');
    };
    browser.execute({ type: 'select', id: page.id });
    browser.execute({ type: 'print' });
    assert.equal(printed, 1);
    assert.equal(press(page.contents, 'p'), true);
    assert.equal(printed, 2);
    assert.equal(press(page.contents, 'p', { shift: true }), false);
    assert.equal(printed, 2);
    page.contents.print = real;

    assert.equal(await browser.closeAll(), true);
    browser.dispose();
    window.destroy();
}

/**
 * A window the checks of input and of capture can use without a person seeing it: shown (a hidden window gets no input and cannot be captured), off the screen,
 * transparent, never focused, and deaf to the pointer. The agent's own check uses the same.
 */
async function openOffscreenWindow() {
    app.setActivationPolicy?.('accessory');
    const window = new BrowserWindow({
        show: false,
        x: -3000,
        y: 0,
        width: 1000,
        height: 900,
        focusable: false,
        webPreferences: { sandbox: true },
    });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<html><body></body></html>');
    window.showInactive();
    await pause(100);
    return window;
}

/** What a page says of the screen it runs on. */
const read = contents =>
    contents.executeJavaScript(`({
        width: innerWidth, height: innerHeight, ratio: devicePixelRatio, screenWidth: screen.width,
        coarse: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches,
        touchPoints: navigator.maxTouchPoints, agent: navigator.userAgent, mobileHint: navigator.userAgentData?.mobile
    })`);

/** Polls what the page reports until it matches, so a slow machine fails with what the page said instead of racing a fixed sleep. */
async function settle(contents, expected, message) {
    const deadline = Date.now() + 5000;
    for (;;) {
        const seen = await read(contents);
        if (Object.entries(expected).every(([key, value]) => seen[key] === value)) return seen;
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}; the page reports ${JSON.stringify(seen)}`);
        await pause(25);
    }
}

/**
 * The size a page is drawn at (Stage 6): the person's picker sends `viewport` and the page must be that size, with the pixel ratio, touch and user agent of a device when it
 * is one; the native view is that size, centered in the area and scaled down when it does not fit, and a click on it lands on what the page shows there; the size belongs
 * to the tab, survives a navigation that changes the page's renderer, and ends with a reset, leaving no debugger attached.
 */
async function checkViewport(base, otherBase, BrowserViews) {
    const window = await openOffscreenWindow();
    const browser = new BrowserViews(window, session.fromPartition('persist:browser-viewport-check'), () => undefined);
    const area = { x: 10, y: 20, width: 700, height: 500 };
    const tabOf = id => browser.state().tabs.find(tab => tab.id === id);
    const open = async url => {
        const known = new Set(window.contentView.children);
        const { selectedId } = browser.execute({ type: 'new', url });
        const container = window.contentView.children.find(child => !known.has(child));
        const contents = container.children[0].children[0].webContents;
        await waitFor(() => contents.getURL() === url && !contents.isLoading(), `${url} did not load`);
        contents.setBackgroundThrottling(false);
        return {
            id: selectedId,
            contents,
            container,
            mask: container.children[0],
            view: container.children[0].children[0],
        };
    };
    const pickViewport = viewport => browser.execute({ type: 'viewport', viewport });
    const clicks = contents => contents.executeJavaScript('window.clicks');
    // A press where the view is, as the system would send it; what the page hears is in its own pixels.
    const press = async (contents, x, y) => {
        await contents.executeJavaScript('window.clicks = []');
        contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        await pause(100);
        return clicks(contents);
    };
    let agentInputs = 0;
    browser.onAgentInput = () => agentInputs++;
    browser.execute({ type: 'space', space: 'viewport-space' });
    browser.execute({ type: 'bounds', bounds: area });

    // 1. Auto: the page fills the area, no size is in the state, and no debugger is held.
    const page = await open(`${base}/viewport`);
    assert.equal(tabOf(page.id).viewport, undefined);
    assert.deepEqual(page.container.getBounds(), area);
    assert.equal((await read(page.contents)).width, 700);
    assert.equal(page.contents.debugger.isAttached(), false);

    // 2. A phone that is taller than the area: the page keeps the phone's pixels (size, ratio, touch, user agent), and the view is that size scaled down and centered.
    const iphone = { width: 402, height: 874, mobile: true, deviceScaleFactor: 3, device: 'iphone-18-pro' };
    const before = agentInputs;
    pickViewport(iphone);
    assert.deepEqual(tabOf(page.id).viewport, iphone);
    assert.equal(agentInputs, before + 1, 'a change the person made did not pause the agent');
    const phone = await settle(
        page.contents,
        { width: 402, height: 874, ratio: 3 },
        'the page is not drawn as the phone'
    );
    assert.equal(phone.coarse, true, 'a phone has no coarse pointer');
    assert.equal(phone.hover, false);
    assert.equal(phone.touchPoints, 5);
    assert.equal(phone.screenWidth, 402);
    assert.match(phone.agent, /iPhone; CPU iPhone OS/);
    assert.equal(phone.mobileHint, true);
    const scale = 500 / 874;
    const viewWidth = Math.floor(402 * scale);
    const viewHeight = 500;
    const left = Math.floor((700 - viewWidth) / 2);
    assert.deepEqual(page.container.getBounds(), { x: area.x + left, y: area.y, width: viewWidth, height: viewHeight });
    assert.deepEqual(page.view.getBounds(), { x: 12, y: 12, width: viewWidth, height: viewHeight });
    assert.deepEqual(page.mask.getBounds(), { x: -12, y: -12, width: viewWidth + 24, height: viewHeight + 24 });
    assert.equal(page.contents.debugger.isAttached(), true, 'the tab holds no session for the size it was given');
    // The size is the tab’s: the one that was not given one is still Auto.
    const second = await open(`${base}/viewport?second`);
    assert.equal(tabOf(second.id).viewport, undefined);
    assert.deepEqual(second.container.getBounds(), area);
    assert.equal((await read(second.contents)).width, 700);
    assert.equal(second.contents.debugger.isAttached(), false);
    browser.execute({ type: 'select', id: page.id });
    assert.deepEqual(tabOf(page.id).viewport, iphone);
    assert.deepEqual(page.container.getBounds(), { x: area.x + left, y: area.y, width: viewWidth, height: viewHeight });
    assert.equal(second.container.getVisible(), false);

    // 3. A press on the view lands on what the page shows there: the target's center, in the page's pixels, is the view's scaled by the same factor.
    const hit = await press(page.contents, Math.round(200 * scale), Math.round(350 * scale));
    assert.equal(hit.length, 1, `the press reached the page ${hit.length} times`);
    assert.equal(
        hit[0][2],
        'target',
        `the press at the target's center hit "${hit[0][2]}" at ${hit[0][0]},${hit[0][1]}`
    );
    assert(Math.abs(hit[0][0] - 200) <= 2 && Math.abs(hit[0][1] - 350) <= 2, `the press arrived at ${hit[0]}`);

    // 4. The size stays through a navigation that changes the renderer, and the new page already sees it in its first script.
    const renderer = page.contents.getOSProcessId();
    const crossed = `${otherBase}/viewport`;
    browser.execute({ type: 'navigate', url: crossed });
    await waitFor(
        () => page.contents.getURL() === crossed && !page.contents.isLoading(),
        'the cross-origin page did not load'
    );
    assert.notEqual(page.contents.getOSProcessId(), renderer, 'the navigation did not change the renderer');
    const first = await page.contents.executeJavaScript('window.first');
    assert.deepEqual(
        first.slice(0, 4),
        [402, 874, 3, true],
        `the first script of the new page saw ${JSON.stringify(first)}`
    );
    assert.match(first[4], /iPhone/);
    assert.deepEqual(tabOf(page.id).viewport, iphone);

    // 5. A custom size that is larger than the area: scaled down on the side that does not fit, centered, and a desktop page (its own user agent, ratio 1).
    const wide = { width: 1000, height: 700, mobile: false, deviceScaleFactor: 1 };
    pickViewport(wide);
    const desktop = await settle(
        page.contents,
        { width: 1000, height: 700, ratio: 1, coarse: false },
        'the page is not 1000 x 700'
    );
    assert.doesNotMatch(desktop.agent, /iPhone/);
    assert.equal(desktop.touchPoints, 0);
    const wideScale = Math.min(1, 700 / 1000, 500 / 700);
    const wideWidth = Math.floor(1000 * wideScale);
    const wideHeight = Math.floor(700 * wideScale);
    assert.deepEqual(page.container.getBounds(), {
        x: area.x + Math.floor((700 - wideWidth) / 2),
        y: area.y + Math.floor((500 - wideHeight) / 2),
        width: wideWidth,
        height: wideHeight,
    });
    // Emulated pages keep square corners by extending the rounded mask past the view on all sides.
    assert.deepEqual(page.view.getBounds(), { x: 12, y: 12, width: wideWidth, height: wideHeight });
    assert.deepEqual(page.mask.getBounds(), { x: -12, y: -12, width: wideWidth + 24, height: wideHeight + 24 });
    assert.equal(browser.agentInputScale(page.id), wideScale);
    const wideHit = await press(page.contents, Math.round(200 * wideScale), Math.round(350 * wideScale));
    assert.equal(wideHit[0]?.[2], 'target');

    // 6. The panel changes size: the scale follows it, and the page keeps its size.
    browser.execute({ type: 'bounds', bounds: { ...area, width: 350 } });
    const narrowScale = 350 / 1000;
    assert.equal(browser.agentInputScale(page.id), narrowScale);
    assert.equal(page.container.getBounds().width, Math.floor(1000 * narrowScale));
    assert.equal(
        (await settle(page.contents, { width: 1000, height: 700 }, 'the page lost its size when the panel did')).width,
        1000
    );
    browser.execute({ type: 'bounds', bounds: area });

    // 7. A size that fits is drawn at its size, centered, not scaled.
    pickViewport({ width: 300, height: 400, mobile: false, deviceScaleFactor: 1 });
    await settle(page.contents, { width: 300, height: 400 }, 'the page is not 300 x 400');
    assert.deepEqual(page.container.getBounds(), { x: area.x + 200, y: area.y + 50, width: 300, height: 400 });
    assert.equal(browser.agentInputScale(page.id), 1);

    // 8. Hiding the panel and showing it again keeps the layout.
    browser.execute({ type: 'bounds', bounds: null });
    assert.equal(page.container.getVisible(), false);
    browser.execute({ type: 'bounds', bounds: area });
    assert.deepEqual(page.container.getBounds(), { x: area.x + 200, y: area.y + 50, width: 300, height: 400 });

    // 9. The agent sets the same state, and the person sees it in the tab's state at once; nothing pauses.
    const pauses = agentInputs;
    browser.agentSetViewport(page.id, { width: 500, height: 400, mobile: false, deviceScaleFactor: 1 });
    assert.deepEqual(tabOf(page.id).viewport, { width: 500, height: 400, mobile: false, deviceScaleFactor: 1 });
    assert.equal(agentInputs, pauses, 'the agent paused itself');
    await settle(page.contents, { width: 500, height: 400 }, 'the agent’s size did not reach the page');
    assert.deepEqual(browser.agentViewport(page.id), {
        viewport: { width: 500, height: 400, mobile: false, deviceScaleFactor: 1 },
        width: 500,
        height: 400,
        deviceScaleFactor: 1,
    });

    // 10. Reset: the page is the area's again, the state has no size, and the tab holds no debugger.
    pickViewport(null);
    await settle(page.contents, { width: 700, height: 500, coarse: false }, 'the page did not return to the area');
    assert.equal(tabOf(page.id).viewport, undefined);
    assert.deepEqual(page.container.getBounds(), area);
    assert.deepEqual(page.view.getBounds(), { x: 0, y: 12, width: 700, height: 500 });
    assert.equal(page.contents.debugger.isAttached(), false, 'the tab still holds a session after the reset');
    assert.match((await read(page.contents)).agent, new RegExp(String(process.versions.chrome).split('.')[0]));
    assert.doesNotMatch((await read(page.contents)).agent, /iPhone/);

    // 11. A picture of the page, for the window to hold its place while a menu, a tooltip or a dialog covers the native view (`freeze`): a PNG of the view, as large as the view
    // is on screen, and nothing when no page is shown or the page is not the one that was asked for.
    const pngSize = dataUrl => {
        const bytes = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
        return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    };
    const started = Date.now();
    const picture = await browser.freeze();
    console.log(`freeze: ${Date.now() - started} ms, ${picture ? Math.round(picture.length / 1024) : 0} KB`);
    assert.match(picture, /^data:image\/png;base64,/);
    const ratio = pngSize(picture).width / area.width;
    assert(ratio >= 1, 'the picture is smaller than the view');
    assert.deepEqual(pngSize(picture), { width: area.width * ratio, height: area.height * ratio });
    // A page drawn at a size of its own is a picture of that size, scaled down as the native view is.
    pickViewport({ width: 300, height: 400, mobile: false, deviceScaleFactor: 1 });
    await settle(page.contents, { width: 300, height: 400 }, 'the page is not 300 x 400');
    assert.deepEqual(pngSize(await browser.freeze()), { width: 300 * ratio, height: 400 * ratio });
    pickViewport(null);
    await settle(page.contents, { width: 700, height: 500 }, 'the page did not return to the area');
    // A hidden page has no picture; a picture that was being taken when the page went is thrown away.
    const late = browser.freeze();
    browser.execute({ type: 'bounds', bounds: null });
    assert.equal(await late, null);
    assert.equal(await browser.freeze(), null);
    browser.execute({ type: 'bounds', bounds: area });

    assert.equal(await browser.closeAll(), true);
    browser.dispose();
    window.destroy();
}

/**
 * The agent's side of the size (Stage 6), through the real `BrowserAgent` on the same views: its `viewport` action sets, reads and resets the size the person sees; the page
 * keeps the size, the pixel ratio and the touch while the agent holds the debugger and across a navigation that changes renderer; a screenshot has the size's aspect, and a click at a
 * point of the page lands there even when the view is the page scaled down. The tab's own session and the agent's lease hand the debugger to each other without losing the size.
 */
async function checkViewportAgent(base, otherBase, BrowserViews, BrowserAgent) {
    const window = await openOffscreenWindow();
    const views = new BrowserViews(window, session.fromPartition('persist:browser-viewport-agent'), () => undefined);
    const area = { x: 10, y: 20, width: 700, height: 500 };
    let pauses = 0;
    views.execute({ type: 'space', space: 'p' });
    views.execute({ type: 'bounds', bounds: area });
    const agent = new BrowserAgent(() => undefined);
    const ask = (action, lease = 'l') =>
        agent.execute(
            { type: 'action', actionId: 'a', leaseId: lease, runId: 'r', chatId: 'c', spaceId: 'p', action },
            views
        );
    const clicks = contents => contents.executeJavaScript('window.clicks');
    const click = async (contents, x, y) => {
        await contents.executeJavaScript('window.clicks = []');
        await ask({ type: 'click', target: { x, y } });
        await pause(150);
        return clicks(contents);
    };
    const pngSize = data => {
        const bytes = Buffer.from(data, 'base64');
        return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    };

    // 1. The agent opens a page: Auto, and the size it reads is the area's at the display's ratio.
    await ask({ type: 'open', url: `${base}/viewport` });
    // The agent has bound itself to the views: a change the person makes reaches it as input. The window pauses it then; here the agent goes on, and counts what it was told.
    const told = views.onAgentInput;
    views.onAgentInput = contents => {
        pauses++;
        told(contents);
    };
    const tabId = views.state().selectedId;
    const contents = views.agentTab('p', tabId).contents;
    contents.setBackgroundThrottling(false);
    await waitFor(() => !contents.isLoading(), 'the agent’s page did not load');
    const tab = () => views.state().tabs.find(item => item.id === tabId);
    assert.equal(tab().control?.phase, 'active');
    views.execute({ type: 'close', id: tabId });
    const responsive = JSON.parse((await ask({ type: 'viewport' })).text);
    assert.equal(contents.isDestroyed(), false, 'the person closed the tab while the agent was working');
    assert.equal(responsive.width, 700);
    assert.equal(responsive.height, 500);
    assert.equal(responsive.mobile, false);
    assert.equal(responsive.emulated, false);
    assert.equal(typeof responsive.deviceScaleFactor, 'number');
    assert.equal(tab().viewport, undefined);

    // 2. A phone's size from the agent: the page is that size with touch and a mobile user agent, the tab's state says so at once, and the agent did not pause itself.
    const beforePauses = pauses;
    const set = await ask({ type: 'viewport', width: 402, height: 874, mobile: true, deviceScaleFactor: 3 });
    assert.equal(set.text, 'Viewport set to 402x874 at 3x, mobile');
    assert.deepEqual(tab().viewport, { width: 402, height: 874, mobile: true, deviceScaleFactor: 3 });
    assert.equal(pauses, beforePauses, 'the agent paused itself');
    const phone = await settle(
        contents,
        { width: 402, height: 874, ratio: 3 },
        'the agent’s size did not reach the page'
    );
    assert.equal(phone.coarse, true);
    assert.equal(phone.touchPoints, 5);
    assert.match(phone.agent, /Android/, 'a mobile size from no device presents an Android phone');
    assert.deepEqual(JSON.parse((await ask({ type: 'viewport' })).text), {
        width: 402,
        height: 874,
        deviceScaleFactor: 3,
        mobile: true,
        emulated: true,
    });

    // 3. The view is the phone scaled down to the area and centered, and what the agent captures has the phone's aspect.
    const scale = 500 / 874;
    const shot = await ask({ type: 'screenshot' });
    assert(shot.image, 'the agent got no screenshot');
    const size = pngSize(shot.image.data);
    assert(
        Math.abs(size.width / size.height - 402 / 874) < 0.01,
        `the screenshot is ${size.width} x ${size.height}, not the phone's aspect`
    );
    assert.equal(views.agentInputScale(tabId), scale);

    // 4. A click at a point of the page lands there, though the view is the page scaled down (the agent says where in the page, the system takes where in the view).
    const hit = await click(contents, 200, 350);
    assert.equal(hit.length, 1, `the click reached the page ${hit.length} times`);
    assert.equal(
        hit[0][2],
        'target',
        `the click at the target's center hit "${hit[0][2]}" at ${hit[0][0]},${hit[0][1]}`
    );
    assert(Math.abs(hit[0][0] - 200) <= 2 && Math.abs(hit[0][1] - 350) <= 2, `the click arrived at ${hit[0]}`);

    // 5. The size stays through a navigation the agent makes that changes the renderer, and the new page sees it in its first script.
    const renderer = contents.getOSProcessId();
    await ask({ type: 'navigate', url: `${otherBase}/viewport` });
    await waitFor(
        () => contents.getURL() === `${otherBase}/viewport` && !contents.isLoading(),
        'the page did not load'
    );
    assert.notEqual(contents.getOSProcessId(), renderer, 'the navigation did not change the renderer');
    const first = await contents.executeJavaScript('window.first');
    assert.deepEqual(first.slice(0, 4), [402, 874, 3, true], `the first script saw ${JSON.stringify(first)}`);

    // 6. A size with no device: a desktop page of that size, scaled down by a different factor, and the click still lands.
    await ask({ type: 'viewport', width: 1000, height: 700 });
    const desktop = await settle(
        contents,
        { width: 1000, height: 700, ratio: 1, coarse: false },
        'the page is not 1000 x 700'
    );
    assert.doesNotMatch(desktop.agent, /Android/);
    assert.equal(views.agentInputScale(tabId), 0.7);
    const wide = await click(contents, 200, 350);
    assert.equal(wide[0]?.[2], 'target', `the click at the target's center hit ${JSON.stringify(wide)}`);
    assert(Math.abs(wide[0][0] - 200) <= 2 && Math.abs(wide[0][1] - 350) <= 2, `the click arrived at ${wide[0]}`);

    // 7. The person changes the size while the agent holds the page: the window pauses the agent, and the last change is the one the page has.
    const person = { width: 402, height: 874, mobile: true, deviceScaleFactor: 3, device: 'iphone-18-pro' };
    const beforePerson = pauses;
    views.execute({ type: 'viewport', viewport: person });
    assert.equal(pauses, beforePerson + 1, 'a change the person made did not reach the agent');
    await settle(contents, { width: 402, height: 874, ratio: 3 }, 'the person’s size did not reach the page');
    assert.match((await read(contents)).agent, /iPhone/);
    const last = await ask({ type: 'viewport' });
    assert.equal(JSON.parse(last.text).emulated, true);
    assert.equal(typeof last.userActiveMs, 'number', 'the agent was not told the person was at the page');

    // 8. The agent resets: the page is the area's again, the tab has no size, and the page is no longer a touch screen.
    const reset = await ask({ type: 'viewport', reset: true });
    assert.match(reset.text, /^Viewport follows the panel, 700x500 at [\d.]+x$/);
    assert.equal(tab().viewport, undefined);
    await settle(contents, { width: 700, height: 500, coarse: false }, 'the page did not return to the area');
    assert.equal(views.agentInputScale(tabId), 1);

    // 9. The lease ends, and no debugger is left on a tab that has no size.
    agent.end('l');
    await waitFor(() => !contents.debugger.isAttached(), 'the debugger was not released after the lease');

    // 10. A tab the person drew at a size, and then the agent takes it: the size goes on through the agent's session, and when the lease ends the tab takes its own session back.
    views.execute({ type: 'viewport', viewport: person });
    await settle(contents, { width: 402, height: 874, ratio: 3 }, 'the person’s size did not reach the page');
    assert.equal(contents.debugger.isAttached(), true, 'the tab does not hold its own session while it has a size');
    await ask({ type: 'open', url: `${base}/viewport` }, 'l2');
    assert.equal(views.state().selectedId, tabId, 'the agent did not take the tab');
    await waitFor(() => !contents.isLoading(), 'the page did not load for the agent');
    const held = await settle(
        contents,
        { width: 402, height: 874, ratio: 3, coarse: true },
        'the size was lost to the agent’s session'
    );
    assert.match(held.agent, /iPhone/);
    assert.deepEqual((await contents.executeJavaScript('window.first')).slice(0, 4), [402, 874, 3, true]);
    assert.deepEqual(tab().viewport, person);
    agent.end('l2');
    await pause(500);
    const kept = await settle(
        contents,
        { width: 402, height: 874, ratio: 3, coarse: true },
        'the size was lost when the lease ended'
    );
    assert.match(kept.agent, /iPhone/);
    assert.equal(contents.debugger.isAttached(), true, 'the tab did not take its own session back');

    // 11. The person resets: the page is the area's, and the tab holds no debugger.
    views.execute({ type: 'viewport', viewport: null });
    await settle(contents, { width: 700, height: 500, coarse: false }, 'the page did not return to the area');
    await waitFor(() => !contents.debugger.isAttached(), 'the tab still holds a session after the reset');

    // 12. A page that refuses to be closed by the agent stays open, and keeps the size it had; one that does not is closed with its size.
    views.execute({ type: 'viewport', viewport: person });
    await settle(contents, { width: 402, height: 874, ratio: 3 }, 'the person’s size did not reach the page');
    await contents.executeJavaScript(
        "window.onbeforeunload = event => { event.preventDefault(); event.returnValue = ''; }; document.body.click()",
        true
    );
    assert.equal(await views.closeAgentTab('p', tabId), false, 'a page that refuses to close was closed');
    assert.deepEqual(tab().viewport, person, 'the tab lost its size when its page refused to close');
    await settle(
        contents,
        { width: 402, height: 874, ratio: 3, coarse: true },
        'the page lost its size when it refused to close'
    );
    assert.equal(contents.debugger.isAttached(), true, 'the tab did not take its own session back');
    await contents.executeJavaScript('window.onbeforeunload = null', true);
    assert.equal(await views.closeAgentTab('p', tabId), true, 'the page was not closed');
    assert.equal(
        views.state().tabs.some(item => item.id === tabId),
        false
    );

    agent.endAll();
    assert.equal(await views.closeAll(), true);
    views.dispose();
    window.destroy();
}

/**
 * The compact preview (CLO-730): the panel's page is drawn small in the window's corner, at the size it had in the panel, scaled down. The page is not laid out again, the
 * agent's guards see a page on screen and its clicks land where it means them, expanding and collapsing keep the same page without loading it again, and a hidden or
 * minimized window, another project and a pause all stop the agent as they do for the panel.
 */
async function checkPreview(base, BrowserViews, BrowserAgent) {
    const window = await openOffscreenWindow();
    const views = new BrowserViews(window, session.fromPartition('persist:browser-preview-check'), () => undefined);
    const area = { x: 10, y: 20, width: 700, height: 500 };
    const corner = { x: 800, y: 60, width: 144, height: 90 };
    views.execute({ type: 'space', space: 'p' });
    views.execute({ type: 'bounds', bounds: area });
    const agent = new BrowserAgent(() => undefined);
    const ask = action =>
        agent.execute(
            { type: 'action', actionId: 'a', leaseId: 'lp', runId: 'r', chatId: 'c', spaceId: 'p', action },
            views
        );
    await ask({ type: 'open', url: `${base}/viewport` });
    const tabId = views.state().selectedId;
    const contents = views.agentTab('p', tabId).contents;
    contents.setBackgroundThrottling(false);
    await waitFor(() => !contents.isLoading(), 'the agent’s page did not load');
    await settle(contents, { width: 700, height: 500 }, 'the page does not fill the panel');
    const container = window.contentView.children.find(child => child.getVisible());
    const view = container.children[0].children[0];
    assert.equal(view.webContents, contents);
    let loads = 0;
    contents.on('did-start-loading', () => loads++);

    // 1. The preview: the page keeps the panel's size and is drawn into the corner scaled down, with all four corners rounded.
    views.execute({ type: 'bounds', bounds: corner, preview: true });
    assert.equal(views.previewShown, true);
    assert.equal(views.controlVisible, true, 'the preview is not a page on screen');
    assert.equal(views.agentVisible(tabId, 'p'), true, 'the agent does not see the preview as its page on screen');
    const scale = Math.min(144 / 700, 90 / 500);
    const width = Math.floor(700 * scale);
    const height = Math.floor(500 * scale);
    assert.deepEqual(container.getBounds(), {
        x: corner.x + Math.floor((144 - width) / 2),
        y: corner.y + Math.floor((90 - height) / 2),
        width,
        height,
    });
    assert(width <= 144 && height <= 90, `the preview is ${width} x ${height}`);
    assert.deepEqual(view.getBounds(), { x: 0, y: 0, width, height });
    assert.equal(views.agentInputScale(tabId), scale);
    await settle(contents, { width: 700, height: 500 }, 'the page was laid out again for the preview');
    assert.equal(views.state().tabs.find(tab => tab.id === tabId).viewport, undefined, 'the preview shows as a size');
    const read = JSON.parse((await ask({ type: 'viewport' })).text);
    assert.equal(read.width, 700);
    assert.equal(read.height, 500);
    assert.equal(read.emulated, false);

    // 2. The agent works in the preview: a click at a point of the page lands there, as the view is the page scaled down.
    await contents.executeJavaScript('window.clicks = []');
    await ask({ type: 'click', target: { x: 200, y: 350 } });
    await pause(150);
    const hit = await contents.executeJavaScript('window.clicks');
    assert.equal(hit.length, 1, `the click reached the page ${hit.length} times`);
    assert.equal(hit[0][2], 'target', `the click hit "${hit[0][2]}" at ${hit[0][0]},${hit[0][1]}`);
    const shot = await ask({ type: 'screenshot' });
    const bytes = Buffer.from(shot.image.data, 'base64');
    console.log(`preview screenshot: ${bytes.readUInt32BE(16)} x ${bytes.readUInt32BE(20)}`);

    // 3. Expand: the panel's page again, the same page, not loaded again, and no size left on it.
    views.execute({ type: 'bounds', bounds: null });
    views.execute({ type: 'bounds', bounds: area });
    assert.equal(views.previewShown, false);
    assert.deepEqual(container.getBounds(), area);
    assert.deepEqual(view.getBounds(), { x: 0, y: 12, width: 700, height: 500 });
    assert.equal(views.agentInputScale(tabId), 1);
    await settle(contents, { width: 700, height: 500 }, 'the page lost its size when the panel came back');
    // 4. Switch tabs while the agent is navigating in the open panel. Its native view moves to the ready preview.
    const other = views.execute({ type: 'new', url: `${base}/viewport` }).selectedId;
    assert.notEqual(other, tabId);
    const otherContents = views.agentTab('p', other, false, false).contents;
    otherContents.setBackgroundThrottling(false);
    await waitFor(
        () => otherContents.getURL() === `${base}/viewport` && !otherContents.isLoading(),
        'the other tab did not load'
    );
    views.execute({ type: 'select', id: tabId });
    views.execute({ type: 'previewBounds', bounds: corner, tabId, whenUnselected: true });
    assert.equal(views.previewShown, false, 'the preview duplicates the selected panel page');
    const otherContainer = window.contentView.children.find(
        child => child.children[0].children[0].webContents === otherContents
    );
    contents.once('did-start-loading', () => views.execute({ type: 'select', id: other }));
    const destination = `${base}/viewport?panel-switch`;
    assert.equal((await ask({ type: 'navigate', url: destination })).url, destination);
    assert.equal(views.state().selectedId, other);
    assert.equal(views.agentVisible(tabId, 'p'), true);
    assert.equal(views.previewShown, true);
    assert.equal(container.getBounds().width, width);
    assert.equal(views.agentInputScale(tabId), scale);
    assert.equal(views.agentInputScale(other), 1);
    assert.equal(otherContainer.getVisible(), true);
    assert.deepEqual(otherContainer.getBounds(), area);
    const panelImage = await views.freeze();
    assert.match(panelImage, /^data:image\/png;base64,/);
    assert(Buffer.from(panelImage.split(',')[1], 'base64').readUInt32BE(16) >= area.width);

    views.execute({ type: 'bounds', bounds: null });
    assert.equal(otherContainer.getVisible(), false);
    assert.equal(views.agentVisible(tabId, 'p'), true, 'clearing the panel hid the preview');
    views.execute({ type: 'bounds', bounds: area });
    views.execute({ type: 'previewBounds', bounds: null });
    assert.equal(otherContainer.getVisible(), true, 'clearing the preview hid the panel');
    views.execute({ type: 'previewBounds', bounds: corner, tabId, whenUnselected: true });

    views.execute({ type: 'select', id: tabId });
    assert.equal(views.previewShown, false);
    assert.deepEqual(container.getBounds(), area);
    assert.equal(otherContainer.getVisible(), false);
    assert.equal(loads, 1, 'moving the native view caused an extra navigation');
    loads = 0;

    // 5. Collapse while a browser action is starting, with another tab selected in the panel.
    views.execute({ type: 'select', id: other });
    views.execute({ type: 'previewBounds', bounds: null });
    views.execute({ type: 'bounds', bounds: null });
    const inspected = ask({ type: 'viewport' }).catch(error => error);
    await pause(75);
    views.execute({ type: 'bounds', bounds: corner, preview: true, previewTabId: tabId });
    const inspection = await inspected;
    if (inspection instanceof Error) throw inspection;
    assert.equal(JSON.parse(inspection.text).width, 700);
    assert.equal(container.getBounds().width, width);
    assert.equal(views.state().selectedId, other, 'the preview displaced the panel selection');
    assert.equal(views.agentVisible(tabId, 'p'), true);
    assert.equal(views.agentVisible(other, 'p'), false);
    views.execute({ type: 'close', id: other });
    await waitFor(() => views.state().selectedId === tabId, 'the other tab did not close');
    assert.equal(loads, 0, 'expanding or collapsing loaded the page again');
    assert.equal(views.agentTab('p', tabId).contents, contents);
    const docked = { x: 600, y: 400, width: 350, height: 150 };
    views.execute({ type: 'bounds', bounds: docked, preview: true, previewFillWidth: true });
    assert.deepEqual(container.getBounds(), docked);
    assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 350, height: 250 });
    assert.equal(views.agentInputScale(tabId), 350 / 700);
    await settle(contents, { width: 700, height: 500 }, 'the docked preview changed the page layout');

    // A minimized window and a hidden preview stop the agent, and no action runs behind them.
    window.isMinimized = () => true;
    assert.equal(views.controlVisible, false, 'a minimized window still counts as on screen');
    await assert.rejects(ask({ type: 'click', target: { x: 200, y: 350 } }), /not visible|unavailable/i);
    delete window.isMinimized;
    assert.equal(views.controlVisible, true);
    views.execute({ type: 'bounds', bounds: null });
    assert.equal(views.agentVisible(tabId, 'p'), false);
    assert.equal(container.getVisible(), false);
    await assert.rejects(ask({ type: 'click', target: { x: 200, y: 350 } }), /not visible|unavailable/i);

    // 6. Pause before hiding: a paused agent does nothing, shown or not.
    views.execute({ type: 'bounds', bounds: corner, preview: true });
    views.execute({ type: 'agentPause' });
    assert.equal(views.state().tabs.find(tab => tab.id === tabId).control?.phase, 'paused');
    await assert.rejects(ask({ type: 'click', target: { x: 200, y: 350 } }), /paused/i);
    views.execute({ type: 'agentResume' });
    assert.equal(views.state().tabs.find(tab => tab.id === tabId).control?.phase, 'active');

    // 7. Another project on show: its own tabs only, the page of the first is hidden and out of the agent's reach.
    views.execute({ type: 'space', space: 'q' });
    assert.equal(views.agentVisible(tabId, 'p'), false);
    assert.equal(container.getVisible(), false);
    assert.equal(views.state().tabs.length, 0);
    await assert.rejects(ask({ type: 'click', target: { x: 200, y: 350 } }), /not visible|unavailable|changed/i);
    views.execute({ type: 'space', space: 'p' });
    assert.equal(views.agentVisible(tabId, 'p'), true);
    await settle(
        contents,
        { width: 700, height: 500 },
        'the preview did not keep the panel’s size back in its project'
    );

    // 8. The lease ends in the preview, and the panel comes back: no debugger is left on a page with no size.
    agent.end('lp');
    views.execute({ type: 'bounds', bounds: area });
    await settle(contents, { width: 700, height: 500 }, 'the page did not return to the panel');
    await waitFor(() => !contents.debugger.isAttached(), 'the preview left a debugger on the page');
    assert.equal(loads, 0, 'the page was loaded again');

    // 9. Opening with no bounds on screen waits for the compact preview to report bounds and loads at the fallback desktop size.
    views.execute({ type: 'bounds', bounds: null });
    const freshViews = new BrowserViews(
        window,
        session.fromPartition('persist:browser-preview-open-check'),
        () => undefined
    );
    freshViews.execute({ type: 'space', space: 'p' });
    const freshAgent = new BrowserAgent(() => undefined);
    const opening = freshAgent.execute(
        {
            type: 'action',
            actionId: 'a2',
            leaseId: 'lp-fresh',
            runId: 'r2',
            chatId: 'c2',
            spaceId: 'p',
            action: { type: 'open', url: `${base}/viewport` },
        },
        freshViews
    );
    await waitFor(
        () => freshViews.state().tabs.some(tab => tab.control?.phase === 'active'),
        'preview control state did not appear'
    );
    freshViews.execute({ type: 'bounds', bounds: corner, preview: true });
    const opened = await opening;
    assert.equal(opened.url, `${base}/viewport`);
    const freshContents = freshViews.agentTab('p', opened.tabId).contents;
    freshContents.setBackgroundThrottling(false);
    await waitFor(() => !freshContents.isLoading(), 'the fresh preview page did not load');
    await settle(
        freshContents,
        { width: 1280, height: 800 },
        'the fresh preview did not lay out at the fallback desktop size'
    );
    freshAgent.endAll();
    assert.equal(await freshViews.closeAll(), true);
    freshViews.dispose();

    agent.endAll();
    assert.equal(await views.closeAll(), true);
    views.dispose();
    window.destroy();
}

app.whenReady()
    .then(async () => {
        const { BrowserViews } = require(path.join(root, 'browser.cjs'));
        const { BrowserAgent } = require(path.join(root, 'browserAgent.cjs'));
        await checkLocalImageLink(BrowserViews);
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
            } else if (request.url?.startsWith('/viewport')) {
                // What a page at a chosen size reads: its first script's view of the screen, and where a press lands.
                response.end(
                    '<!doctype html><meta name="viewport" content="width=device-width"><title>Viewport</title><style>body{margin:0}#target{position:absolute;left:100px;top:300px;width:200px;height:100px;background:#06c}</style><div id="target"></div><script>window.first=[innerWidth,innerHeight,devicePixelRatio,matchMedia("(pointer: coarse)").matches,navigator.userAgent];window.clicks=[];addEventListener("mousedown",e=>window.clicks.push([Math.round(e.clientX),Math.round(e.clientY),e.target.id||""]))</script>'
                );
            } else if (request.url?.startsWith('/find')) {
                // Three matches of `needle`, and a page tall enough that the last one is below the fold.
                response.end(
                    '<title>Find</title><p>needle one</p><p>other</p><p>Needle two</p><div style="height:900px"></div><p>needle three</p>'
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
        assert.equal(browser.execute({ type: 'reopen', space: 'check-space' }).tabs.length, 2);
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
        await checkReopen(`http://127.0.0.1:${address.port}`, BrowserViews);
        await checkEmptyTab(`http://127.0.0.1:${address.port}`, requests, BrowserViews);
        await checkPageMenu(`http://127.0.0.1:${address.port}`, BrowserViews);
        // `localhost` is another site than `127.0.0.1`, so a page that goes there changes renderer.
        await checkViewport(`http://127.0.0.1:${address.port}`, `http://localhost:${address.port}`, BrowserViews);
        await checkViewportAgent(
            `http://127.0.0.1:${address.port}`,
            `http://localhost:${address.port}`,
            BrowserViews,
            BrowserAgent
        );
        await checkPreview(`http://127.0.0.1:${address.port}`, BrowserViews, BrowserAgent);
        server.close();
        console.log('Browser native check passed');
        app.exit(0);
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
