const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, dialog, session } = require('electron');

const root = process.env.CLOWDY_BROWSER_CHECK_DIR;
if (!root) throw new Error('Browser check needs its isolated directory');
app.setPath('userData', path.join(root, 'profile'));
app.on('window-all-closed', () => undefined);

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
            selected: 1,
        });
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
        server.close();
        console.log('Browser native check passed');
        app.exit(0);
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
