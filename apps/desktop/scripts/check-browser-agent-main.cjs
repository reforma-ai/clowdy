const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, nativeImage, session } = require('electron');

const dir = process.env.CLOWDY_BROWSER_CHECK_DIR;
if (!dir) throw new Error('Missing isolated browser check directory');

function pageContents(view) {
    if (view.webContents) return view.webContents;
    for (const child of view.children) {
        const contents = pageContents(child);
        if (contents) return contents;
    }
    return undefined;
}
app.setPath('userData', path.join(dir, 'profile'));
app.on('window-all-closed', () => undefined);

app.whenReady()
    .then(async () => {
        const { BrowserViews } = require(path.join(dir, 'browser.cjs'));
        const { BrowserControl } = require(path.join(dir, 'browserControl.cjs'));
        const window = new BrowserWindow({ width: 800, height: 600, show: true, webPreferences: { sandbox: true } });
        app.focus({ steal: true });
        window.focus();
        await window.loadURL('data:text/html,<html><body>Browser test host</body></html>');
        const browserSession = session.fromPartition('browser-check');
        let cover;
        let browser = new BrowserViews(window, browserSession, () => undefined);
        browserSession.webRequest.onBeforeRequest((details, callback) => {
            callback({
                cancel:
                    details.webContentsId !== undefined &&
                    browser.blocksRemoteRequest(details.webContentsId, details.url),
            });
        });
        browser.execute({ type: 'bounds', bounds: { x: 0, y: 0, width: 800, height: 600 } });
        const controller = new BrowserControl(
            (request, remote, valid) =>
                browser.controlAction(request.leaseId, request.chatId, request.action, remote, valid),
            id => browser.revokeControl(id),
            id => browser.releaseControl(id)
        );
        browser.onTakeover = id => controller.takeover(id);
        const NativeWebSocket = globalThis.WebSocket;
        globalThis.WebSocket = class extends NativeWebSocket {
            constructor(...args) {
                super(...args);
                this.addEventListener('open', () => fs.writeFileSync(path.join(dir, 'ready'), 'ready'));
            }
        };
        // Give the shown native window a compositor surface before the first capture.
        setTimeout(
            () =>
                controller.setDaemon(
                    { url: process.env.CLOWDY_CHECK_DAEMON, token: process.env.CLOWDY_CHECK_TOKEN },
                    process.env.CLOWDY_CHECK_REMOTE === 'true'
                ),
            500
        );
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', async value => {
            for (const line of value.split('\n')) {
                if (line === 'verify-image') {
                    const image = nativeImage.createFromBuffer(fs.readFileSync(path.join(dir, 'capture.png')));
                    const { width, height } = image.getSize();
                    if (!width || !height) throw new Error('Capture is empty');
                    const offset = (Math.floor(height * 0.75) * width + Math.floor(width * 0.75)) * 4;
                    const pixel = [...image.toBitmap().subarray(offset, offset + 4)];
                    const contents = pageContents(window.contentView);
                    const visibility = contents.mainFrame.visibilityState;
                    const pageVisibility = await contents.executeJavaScript('document.visibilityState');
                    fs.writeFileSync(
                        path.join(dir, 'image-pixel.json'),
                        JSON.stringify({ pixel, visibility, pageVisibility })
                    );
                }
                if (line === 'cover') {
                    cover = new BrowserWindow({
                        ...window.getBounds(),
                        frame: false,
                        show: false,
                        alwaysOnTop: true,
                        backgroundColor: '#ee0000',
                    });
                    await cover.loadURL('data:text/html,<body style="background:red">Synthetic cover</body>');
                    cover.show();
                    cover.focus();
                    for (let attempt = 0; attempt < 40; attempt++) {
                        if (pageContents(window.contentView).mainFrame.visibilityState === 'hidden') break;
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    const coveredContents = pageContents(window.contentView);
                    fs.writeFileSync(
                        path.join(dir, 'covered'),
                        JSON.stringify({
                            native: coveredContents.mainFrame.visibilityState,
                            page: await coveredContents.executeJavaScript('document.visibilityState'),
                            host: window.webContents.mainFrame.visibilityState,
                            windowVisible: window.isVisible(),
                        })
                    );
                }
                if (line === 'uncover') {
                    cover?.destroy();
                    cover = undefined;
                    app.focus({ steal: true });
                    window.focus();
                    for (let attempt = 0; attempt < 40; attempt++) {
                        if (pageContents(window.contentView).mainFrame.visibilityState === 'visible') break;
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    fs.writeFileSync(
                        path.join(dir, 'uncovered'),
                        pageContents(window.contentView).mainFrame.visibilityState
                    );
                }
                if (line === 'takeover') {
                    const id = browser.state().selectedId;
                    if (id) browser.execute({ type: 'takeover', id });
                    fs.writeFileSync(path.join(dir, 'taken-over'), 'yes');
                }
                if (line === 'takeover-and-check') {
                    const id = browser.state().selectedId;
                    const old = pageContents(window.contentView);
                    if (id) browser.execute({ type: 'takeover', id });
                    for (let attempt = 0; attempt < 100 && !old.isDestroyed(); attempt++)
                        await new Promise(resolve => setTimeout(resolve, 20));
                    fs.writeFileSync(
                        path.join(dir, 'destruction.json'),
                        JSON.stringify({
                            destroyed: old.isDestroyed(),
                            state: browser.state(),
                        })
                    );
                }
                if (
                    line === 'disconnect-and-check' ||
                    line === 'destroy-and-check' ||
                    line === 'crash-and-check' ||
                    line === 'watch-destruction'
                ) {
                    const old = pageContents(window.contentView);
                    if (line === 'disconnect-and-check') controller.close();
                    else if (line === 'crash-and-check') old.forcefullyCrashRenderer();
                    else if (line === 'destroy-and-check') old.close();
                    else fs.writeFileSync(path.join(dir, 'watch-ready'), 'yes');
                    for (let attempt = 0; attempt < 100 && !old.isDestroyed(); attempt++)
                        await new Promise(resolve => setTimeout(resolve, 20));
                    fs.writeFileSync(
                        path.join(dir, 'destruction.json'),
                        JSON.stringify({
                            destroyed: old.isDestroyed(),
                            state: browser.state(),
                        })
                    );
                }
                if (line === 'reopen') {
                    const state = browser.state();
                    const tab = state.tabs.find(item => item.id === state.selectedId);
                    if (tab) browser.execute({ type: 'navigate', url: tab.url });
                }
                if (line === 'check-interruption')
                    fs.writeFileSync(path.join(dir, 'interruption.json'), JSON.stringify(browser.state()));
                if (line === 'restore-interruption') {
                    const state = browser.state();
                    const tabs = state.tabs.map(tab => ({
                        url: tab.url,
                        title: tab.title,
                        interrupted: tab.interrupted,
                    }));
                    const selected = state.tabs.findIndex(tab => tab.id === state.selectedId);
                    browser.dispose();
                    browser = new BrowserViews(window, browserSession, () => undefined);
                    browser.execute({ type: 'bounds', bounds: { x: 0, y: 0, width: 800, height: 600 } });
                    browser.restore({ tabs, selected });
                    await new Promise(resolve => setTimeout(resolve, 300));
                    fs.writeFileSync(path.join(dir, 'restored.json'), JSON.stringify(browser.state()));
                }
                if (line === 'process-before' || line === 'process-after') {
                    const contents = pageContents(window.contentView);
                    fs.writeFileSync(path.join(dir, line), String(contents.mainFrame.processId));
                }
                if (line === 'hide') {
                    window.hide();
                    fs.writeFileSync(path.join(dir, 'hidden'), 'yes');
                }
                if (line === 'minimize') {
                    window.minimize();
                    for (let attempt = 0; attempt < 100 && !window.isMinimized(); attempt++)
                        await new Promise(resolve => setTimeout(resolve, 20));
                    if (!window.isMinimized()) throw new Error('Window did not minimize');
                    fs.writeFileSync(path.join(dir, 'hidden'), 'yes');
                }
                if (line === 'show') {
                    if (window.isMinimized()) window.restore();
                    window.show();
                    app.focus({ steal: true });
                    window.focus();
                    for (let attempt = 0; attempt < 40; attempt++) {
                        if (window.webContents.mainFrame.visibilityState === 'visible') break;
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    fs.writeFileSync(path.join(dir, 'shown'), window.webContents.mainFrame.visibilityState);
                }
                if (line === 'quit') {
                    controller.close();
                    browser.dispose();
                    window.destroy();
                    app.exit(0);
                }
            }
        });
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
