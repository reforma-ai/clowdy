const assert = require('node:assert/strict');
const { readFileSync, writeFileSync, readdirSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { app, BrowserWindow, WebContentsView, nativeImage, protocol, ipcMain } = require('electron');
const directory = process.env.CLOWDY_ANNOTATION_CHECK_DIR;
if (!directory) throw new Error('Missing isolated annotation check directory');
app.setPath('userData', path.join(directory, 'profile'));
protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

async function checkTrustedSurface() {
    const { attachAskOverlay, allowAskOverlay, registerAskOverlayIpc } = require(path.join(directory, 'overlay.cjs'));
    registerAskOverlayIpc(ipcMain);
    protocol.handle('app', request => {
        const url = new URL(request.url);
        if (url.pathname === '/surface.js')
            return new Response(readFileSync(path.join(directory, 'surface.js')), {
                headers: { 'Content-Type': 'text/javascript' },
            });
        if (url.pathname === '/real' || url.pathname === '/annotation-overlay.html') {
            const css = readdirSync(directory).find(name => name.endsWith('.css'));
            return new Response(
                `<!doctype html><html><head><link rel="stylesheet" href="/${css}"></head><body ${url.pathname === '/annotation-overlay.html' ? 'style="margin:0;background:transparent;overflow:hidden"' : ''}><div id="root"></div><script type="module" src="/${url.pathname === '/real' ? 'real' : 'annotation-overlay'}.js"></script></body></html>`,
                { headers: { 'Content-Type': 'text/html' } }
            );
        }
        if (/^\/(?:assets\/)?[a-zA-Z0-9_.-]+\.(js|css|woff2?|png|svg)$/.test(url.pathname)) {
            const ext = path.extname(url.pathname);
            return new Response(readFileSync(path.join(directory, url.pathname.slice(1))), {
                headers: {
                    'Content-Type':
                        ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'application/octet-stream',
                },
            });
        }
        const html =
            url.pathname === '/ask-overlay.html'
                ? '<!doctype html><body></body>'
                : '<!doctype html><div id="root"></div><script src="/surface.js"></script>';
        return new Response(html, { headers: { 'Content-Type': 'text/html' } });
    });
    const parent = new BrowserWindow({
        show: false,
        width: 600,
        height: 500,
        webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(directory, 'surface-preload.cjs') },
    });
    const guest = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false },
    });
    parent.contentView.addChildView(guest);
    guest.setBounds({ x: 0, y: 40, width: 600, height: 400 });
    try {
        attachAskOverlay(parent);
        parent.webContents.setWindowOpenHandler(
            ({ url, frameName }) => allowAskOverlay(parent.webContents, url, frameName) ?? { action: 'deny' }
        );
        await guest.webContents.loadFile(path.join(directory, 'page.html'));
        await parent.loadURL('app://clowdy/');
        const until = Date.now() + 5000;
        let child;
        while (Date.now() < until) {
            child = parent.getChildWindows()[0];
            if (
                child &&
                !child.webContents.isLoading() &&
                (await child.webContents.executeJavaScript('!!document.querySelector("textarea")'))
            )
                break;
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert(
            child && (await child.webContents.executeJavaScript('!!document.querySelector("textarea")')),
            'trusted child must mount the native surface portal'
        );
        assert.equal(child.isVisible(), false, 'isolated fixture must never show or focus the child');
        await child.webContents.executeJavaScript(`
            const input = document.querySelector('textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Private comment');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(
            await child.webContents.executeJavaScript('document.querySelector("output").textContent'),
            'Private comment'
        );
        assert.equal(
            await guest.webContents.executeJavaScript(
                'document.body.innerText.includes("Private comment") || !!document.querySelector("textarea")'
            ),
            false
        );
        assert.deepEqual(guest.getBounds(), { x: 0, y: 40, width: 600, height: 400 });
        const { BrowserAnnotationController } = require(path.join(directory, 'annotations.cjs'));
        const update = result =>
            parent.webContents.executeJavaScript(
                `window.dispatchEvent(new CustomEvent('annotation-test', { detail: ${JSON.stringify(result)} }))`
            );
        const captures = [];
        const nativeInputs = [];
        const results = [];
        const controller = new BrowserAnnotationController(event => {
            results.push({
                reason: event.result.reason,
                selection: !!event.result.selection,
            });
            if (event.result.selection) captures.push(event.result.selection);
        });
        const contents = guest.webContents;
        const scope = { tabId: 'surface-tab', owner: 'surface-chat' };
        const target = { contents, valid: () => !contents.isDestroyed(), visible: () => true };
        const command = (type, extra) => controller.command({ type, ...scope, ...extra }, target);
        await contents.executeJavaScript('document.body.style.height="1200px"');
        assert.equal((await command('start')).active, true);
        contents.on('before-mouse-event', (event, input) => {
            nativeInputs.push(input);
            if (controller.pointer(contents, input, 1)) event.preventDefault();
        });
        const wait = async predicate => {
            const until = Date.now() + 3000;
            while (!(await predicate()) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
            assert(await predicate(), 'expected hidden surface state: ' + JSON.stringify({ nativeInputs, results }));
        };
        const sendDrag = (x, y, x2, y2) => {
            contents.sendInputEvent({ type: 'mouseDown', button: 'left', x, y, clickCount: 1, modifiers: ['shift'] });
            contents.sendInputEvent({ type: 'mouseMove', x: x2, y: y2, modifiers: ['shift', 'leftbuttondown'] });
            contents.sendInputEvent({
                type: 'mouseUp',
                button: 'left',
                x: x2,
                y: y2,
                clickCount: 1,
                modifiers: ['shift'],
            });
        };
        sendDrag(295, 100, 340, 140);
        await wait(() => captures.length === 1);
        sendDrag(245, 40, 270, 65);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(captures.length, 1, 'open selection blocks another drag');
        assert.equal(captures[0].target.rects.length, 1);
        const id = captures[0].annotationId;
        const locate = async () => (await command('position', { annotationId: id })).position;
        const original = await locate();
        assert.deepEqual(original, { x: 340, y: 140, viewport: captures[0].viewport });
        await update({ position: original });
        const startTop = await parent.webContents.executeJavaScript('document.querySelector("#composer").style.top');
        await contents.executeJavaScript('window.scrollTo(0,30)');
        await wait(() => contents.executeJavaScript('scrollY === 30'));
        const scrolled = await locate();
        assert.equal(scrolled?.y, original.y - 30);
        await update({ position: scrolled });
        await wait(
            async () =>
                (await parent.webContents.executeJavaScript('document.querySelector("#composer").style.top')) !==
                startTop
        );
        await contents.executeJavaScript('window.scrollTo(0,300)');
        await wait(() => contents.executeJavaScript('scrollY === 300'));
        assert.equal(await locate(), null);
        await update({ position: null });
        await wait(() =>
            parent.webContents.executeJavaScript(
                'document.querySelector("#composer > div").style.visibility === "hidden"'
            )
        );
        await contents.executeJavaScript('window.scrollTo(0,0)');
        await wait(() => contents.executeJavaScript('scrollY === 0'));
        assert.deepEqual(await locate(), original);
        await update({ position: original });
        await wait(() =>
            parent.webContents.executeJavaScript(
                'document.querySelector("#composer > div").style.visibility !== "hidden"'
            )
        );
        assert.equal(
            await child.webContents.executeJavaScript('document.querySelector("output").textContent'),
            'Private comment'
        );
        assert.equal(parent.getChildWindows()[0], child);
        assert.deepEqual(guest.getBounds(), { x: 0, y: 40, width: 600, height: 400 });
        assert.equal(captures.length, 1, 'scroll must not recapture');
        await command('stop');
        console.log('Verified single region with modal composer, scroll away and back without recapture or text loss');
        console.log(
            'Verified trusted native surface portal accepts comment text without exposing it to guest or resizing the native page'
        );
    } finally {
        guest.webContents.close();
        parent.destroy();
    }
}

async function checkRealComposer() {
    const { attachAnnotationSurface, registerAnnotationSurfaceIpc } = require(
        path.join(directory, 'annotation-native.cjs')
    );
    const physical = process.env.CLOWDY_ANNOTATION_VISIBLE === '1';
    const directSpace = process.env.CLOWDY_ANNOTATION_SPACE_DIRECT === '1';
    const focusOnly = physical && process.env.CLOWDY_ANNOTATION_FOCUS_ONLY === '1';
    const helper = process.env.CLOWDY_FOCUS_HELPER;
    registerAnnotationSurfaceIpc(ipcMain, path.join(directory, 'annotation-preload.cjs'), !physical);
    const { BrowserAnnotationController } = require(path.join(directory, 'annotations.cjs'));
    const shots = process.env.CLOWDY_ANNOTATION_REAL_SHOTS;
    mkdirSync(shots, { recursive: true });
    const parent = new BrowserWindow({
        show: false,
        title: 'Clowdy Annotation Focus Fixture',
        width: 600,
        height: 440,
        webPreferences: {
            sandbox: true,
            contextIsolation: true,
            preload: path.join(directory, 'surface-preload.cjs'),
            backgroundThrottling: false,
        },
    });
    const guest = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, offscreen: !physical, backgroundThrottling: false },
    });
    parent.contentView.addChildView(guest);
    guest.setBounds({ x: 0, y: 40, width: 600, height: 360 });
    const contents = guest.webContents;
    let lastSelection;
    let darkTheme = false;
    const suspension = [];
    const controller = new BrowserAnnotationController(
        event => {
            if (event.result.selection) lastSelection = event.result.selection;
            if (event.result.suspended !== undefined) suspension.push(event.result.suspended);
            void parent.webContents.executeJavaScript(
                `window.dispatchEvent(new CustomEvent('annotation-real',{detail:${JSON.stringify(event)}}))`
            );
        },
        () => darkTheme
    );
    const target = {
        contents,
        valid: () => !contents.isDestroyed(),
        visible: () => true,
        pointerPosition: () => ({ x: 550, y: 300, visualScale: 1 }),
    };
    ipcMain.handle('fixture:annotation', (_event, command) => controller.command(command, target));
    attachAnnotationSurface(parent, () => controller.space(contents, false));
    const keyEvents = [];
    parent.webContents.on('before-input-event', (event, input) => {
        if (input.code === 'Space' || input.key === ' ') {
            keyEvents.push({ source: 'parent', type: input.type, code: input.code });
            if (input.type === 'keyUp') controller.space(contents, false);
            else if (controller.spaceFromWindow(contents, 1170)) {
                if (!contents.isFocused()) contents.focus();
                event.preventDefault();
            }
        }
    });
    parent.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('before-mouse-event', (event, input) => {
        if (controller.pointer(contents, input, 1)) event.preventDefault();
    });
    contents.on('before-input-event', (_event, input) => {
        if (input.code === 'Space' || input.key === ' ')
            keyEvents.push({ source: 'guest', type: input.type, code: input.code });
        if (input.code === 'Space' || input.key === ' ') controller.space(contents, input.type === 'keyDown');
    });
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait = async predicate => {
        const until = Date.now() + 8000;
        while (Date.now() < until) {
            if (await predicate()) return;
            await sleep(40);
        }
        throw new Error('Real composer fixture timed out');
    };
    const run = code =>
        parent.webContents.executeJavaScript(code).catch(error => {
            console.error('fixture expression', code);
            throw error;
        });
    const click = (x, y) => {
        contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    };
    const nativeWindowCount = BrowserWindow.getAllWindows().length;
    const child = () =>
        parent.contentView.children.find(
            view =>
                view.webContents &&
                !view.webContents.isDestroyed() &&
                view.getVisible() &&
                view.webContents.getURL().includes('annotation-overlay.html')
        );
    const visibleEditor = async () => {
        const win = child();
        return (
            win &&
            !win.webContents.isLoading() &&
            (await win.webContents.executeJavaScript('!!document.querySelector("textarea")'))
        );
    };
    const snapshot = async name => {
        await sleep(250);
        const win = child();
        const dock = await run(
            `(() => {const el=document.querySelector('#real-page [data-native-surface]'); const r=el.getBoundingClientRect(); return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)};})()`
        );
        const page = await run(`document.querySelector('#real-page').getBoundingClientRect().toJSON()`);
        assert(
            dock.x >= page.left &&
                dock.y >= page.top &&
                dock.width + dock.x <= page.right &&
                dock.height + dock.y <= page.bottom
        );
        assert.deepEqual(win.getBounds(), dock, 'sibling native view must use the measured anchor bounds');
        const viewport = await win.webContents.executeJavaScript('({width:innerWidth,height:innerHeight})');
        if (!physical && (viewport.width !== dock.width || viewport.height !== dock.height)) {
            if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
            await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
                width: dock.width,
                height: dock.height,
                deviceScaleFactor: 1,
                mobile: false,
            });
        }
        await sleep(100);
        writeFileSync(
            path.join(shots, name + '-toolbar.png'),
            (await parent.webContents.capturePage({ x: 0, y: 0, width: 600, height: 40 })).toPNG()
        );
        writeFileSync(path.join(shots, name + '-page.png'), (await contents.capturePage()).toPNG());
        writeFileSync(
            path.join(shots, name + '-editor.png'),
            (await win.webContents.capturePage({ x: 0, y: 0, width: dock.width, height: dock.height })).toPNG()
        );
        writeFileSync(path.join(shots, name + '.json'), JSON.stringify(dock));
        assert.equal(parent.isVisible(), physical);
        if (physical) {
            assert(parent.isFocused(), 'candidate main window must remain active');
            const id = execFileSync(helper, ['window', String(process.pid)], { encoding: 'utf8' }).trim();
            assert(id, 'candidate window id unavailable');
            execFileSync('/usr/sbin/screencapture', ['-x', '-l', id, path.join(shots, name + '-window.png')]);
        }
        assert.equal(parent.getChildWindows().length, 0);
        assert.equal(BrowserWindow.getAllWindows().length, nativeWindowCount);
        return dock;
    };
    try {
        await contents.loadFile(path.join(directory, 'page.html'));
        await contents.executeJavaScript('document.body.style.height="1200px"');
        if (!physical) {
            contents.debugger.attach('1.3');
            await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
                width: 600,
                height: 360,
                deviceScaleFactor: 1,
                mobile: false,
            });
        }
        await parent.loadURL('app://clowdy/real');
        await wait(async () => await run(`!!document.querySelector('[aria-label="Browser comments"]')`));
        if (physical) {
            writeFileSync(
                path.join(directory, 'front-focus.txt'),
                execFileSync(helper, ['front'], { encoding: 'utf8' })
            );
            parent.setTitle('Clowdy Annotation Focus Fixture');
            parent.center();
            parent.show();
            app.focus({ steal: true });
            parent.focus();
            await wait(() => parent.isFocused());
        }
        if (focusOnly) {
            const assertActive = () => {
                assert(parent.isFocused(), 'candidate main window lost activation');
                assert.equal(parent.getChildWindows().length, 0);
                assert.equal(BrowserWindow.getAllWindows().length, nativeWindowCount);
            };
            const windowShot = name => {
                assertActive();
                const id = execFileSync(helper, ['window', String(process.pid)], { encoding: 'utf8' }).trim();
                assert(id);
                execFileSync('/usr/sbin/screencapture', ['-x', '-l', id, path.join(shots, name + '.png')]);
            };
            const osClick = (x, y) => {
                assertActive();
                const origin = parent.getContentBounds();
                execFileSync(helper, ['click', String(origin.x + x), String(origin.y + y)]);
            };
            const toolbar = await run(
                `(() => {const r=document.querySelector('[aria-label="Browser comments"]').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`
            );
            for (let i = 0; i < 5; i++) {
                osClick(toolbar.x, toolbar.y);
                const pressed = i % 2 === 0 ? 'true' : 'false';
                await wait(
                    async () =>
                        await run(
                            `document.querySelector('[aria-label="Browser comments"]').getAttribute('aria-pressed') === '${pressed}'`
                        )
                );
                await sleep(100);
                assertActive();
                assert.equal(child(), undefined);
                assert.equal(
                    await run(`document.body.textContent.includes('Could not start browser comments')`),
                    false
                );
            }
            console.log('Five physical toolbar toggles: active window, no unsolicited composer or startup toast');
            osClick(80, 80);
            await wait(visibleEditor);
            const bounds = child().getBounds();
            osClick(bounds.x + 20, bounds.y + 20);
            execFileSync(helper, ['type', 'Focused comment']);
            await wait(
                async () =>
                    await child().webContents.executeJavaScript(
                        'document.querySelector("textarea").value === "Focused comment"'
                    )
            );
            assertActive();
            assert(child().webContents.isFocused());
            windowShot('01-focused-window');
            osClick(550, 340);
            await wait(() => contents.isFocused());
            assertActive();
            const hidden = () =>
                run(`document.querySelector('#real-page [data-native-surface]').style.visibility === 'hidden'`);
            contents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
            await wait(hidden);
            assertActive();
            assert(!child() || !child().getVisible());
            windowShot('02-space-down-window');
            contents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
            await wait(async () => !(await hidden()));
            await wait(visibleEditor);
            assertActive();
            assert.equal(
                await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
                'Focused comment'
            );
            assert.deepEqual(child().getBounds(), bounds);
            windowShot('03-space-restored-window');
            console.log(
                'Focus-only physical candidate: OS click and typing, same active native window during direct Electron Space down/up; routing',
                keyEvents
            );
            return;
        }
        await run(`document.querySelector('[aria-label="Browser comments"]').click()`);
        await sleep(300);
        assert.equal(
            await run(`document.querySelector('[aria-label="Browser comments"]').getAttribute("aria-pressed")`),
            'true'
        );
        for (let i = 0; i < 3; i++) {
            await run(`document.querySelector('[aria-label="Browser comments"]').click()`);
            await sleep(70);
            assert.equal(await run(`!!document.querySelector('#real-page [data-native-surface]')`), false);
            await run(`document.querySelector('[aria-label="Browser comments"]').click()`);
            await sleep(100);
            assert.equal(
                await run(`document.querySelector('[aria-label="Browser comments"]').getAttribute('aria-pressed')`),
                'true'
            );
            assert.equal(await run(`!!document.querySelector('#real-page [data-native-surface]')`), false);
            assert.equal(child(), undefined);
        }
        // The key starts in the app renderer, then a native page click changes focus.
        // Releasing in the page must restore annotation mode without a mouse move.
        parent.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
        await wait(() => suspension.at(-1) === true);
        click(550, 300);
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
        await wait(() => suspension.at(-1) === false);
        assert.deepEqual(suspension.slice(-2), [true, false]);
        assert.equal(child(), undefined);
        contents.sendInputEvent({ type: 'mouseUp', button: 'left', x: 80, y: 40, clickCount: 1 });
        await sleep(100);
        assert.equal(child(), undefined);
        contents.sendInputEvent({ type: 'mouseMove', x: 550, y: 300 });
        await sleep(150);
        writeFileSync(path.join(shots, '00-empty-gap.png'), (await contents.capturePage()).toPNG());
        click(550, 300);
        await sleep(150);
        assert.equal(await run(`!!document.querySelector('#real-page [data-native-surface]')`), false);
        const cancel = async () => {
            await child().webContents.executeJavaScript(
                `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`
            );
            await wait(async () => !(await run('!!document.querySelector("#real-page [data-native-surface]")')));
        };
        click(80, 40);
        await wait(visibleEditor);
        const warmEditor = child();
        const movedId = lastSelection.annotationId;
        const positionOf = async id =>
            (
                await controller.command(
                    { type: 'position', tabId: 'fixture-tab', owner: 'fixture-chat', annotationId: id },
                    target
                )
            ).position;
        const pinDrag = (x, y, x2, y2) => {
            contents.sendInputEvent({ type: 'mouseDown', button: 'left', x, y, clickCount: 1 });
            contents.sendInputEvent({
                type: 'mouseMove',
                x: (x + x2) / 2,
                y: (y + y2) / 2,
                modifiers: ['leftbuttondown'],
            });
            contents.sendInputEvent({ type: 'mouseMove', x: x2, y: y2, modifiers: ['leftbuttondown'] });
            contents.sendInputEvent({ type: 'mouseUp', button: 'left', x: x2, y: y2, clickCount: 1 });
        };
        // Dropping an element pin's tip on another element rebinds the new comment there, with a fresh capture.
        const buttonCapture = lastSelection.image;
        pinDrag(90, 30, 330, 130);
        await wait(
            async () =>
                lastSelection.retarget === true &&
                lastSelection.target.rect?.x === 240 &&
                (await positionOf(movedId))?.x === 320 &&
                (await positionOf(movedId))?.y === 140
        );
        assert.equal(lastSelection.annotationId, movedId);
        assert.deepEqual(lastSelection.target, { kind: 'element', rect: { x: 240, y: 20, width: 180, height: 200 } });
        assert.notEqual(lastSelection.image, buttonCapture, 'a rebound comment gets a fresh screenshot');
        assert.equal(child(), warmEditor, 'dragging the pin keeps the composer open');
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        await snapshot('06-element-rebound');

        click(550, 300);
        await wait(async () => !child());
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        click(80, 40);
        await wait(visibleEditor);
        assert.equal(child(), warmEditor, 'the editor view is reused after dismissal');
        const typeDraft = async text =>
            child().webContents.executeJavaScript(`(() => {
            const field = document.querySelector('textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(text)});
            field.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        await typeDraft('Keep draft');
        await sleep(100);
        const originalCapture = lastSelection.image;
        click(550, 300);
        await sleep(150);
        assert(await visibleEditor());
        assert.equal(lastSelection.image, originalCapture);
        await typeDraft('Keep edited draft');
        await sleep(100);
        click(550, 300);
        await sleep(150);
        assert(await visibleEditor());
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
            'Keep edited draft'
        );
        click(550, 300);
        await wait(async () => !child());
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        click(330, 120);
        await wait(visibleEditor);
        assert.equal(lastSelection.target.kind, 'element');
        assert.equal(lastSelection.pin.x, 330);
        assert.equal(lastSelection.pin.y, 120);
        assert(
            nativeImage
                .createFromDataURL(lastSelection.image)
                .toBitmap()
                .includes(Buffer.from([248, 106, 109, 255]))
        );
        await snapshot('00-large-element');
        await cancel();
        contents.sendInputEvent({ type: 'mouseMove', x: 50, y: 110 });
        await sleep(250);
        writeFileSync(path.join(shots, '00-caret.png'), (await contents.capturePage()).toPNG());
        contents.sendInputEvent({ type: 'mouseDown', x: 25, y: 110, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseMove', x: 110, y: 155, modifiers: ['leftbuttondown'] });
        contents.sendInputEvent({ type: 'mouseUp', x: 110, y: 155, button: 'left', clickCount: 1 });
        await wait(visibleEditor);
        assert.equal(lastSelection.target.kind, 'text');
        assert.equal(lastSelection.pin.x, 110);
        assert.equal(lastSelection.pin.y, 155);
        assert(await contents.executeJavaScript('getSelection().toString().length>10'));
        await wait(
            async () =>
                await child().webContents.executeJavaScript(
                    'document.activeElement===document.querySelector("textarea")'
                )
        );
        assert(
            await contents.executeJavaScript(
                'getComputedStyle(document.querySelector("p"),"::selection").backgroundColor.includes("109, 106, 248")'
            )
        );
        await snapshot('00-text-selection');
        const selectionId = lastSelection.annotationId;
        await contents.executeJavaScript('window.scrollTo(0,40)');
        const scope = { tabId: 'fixture-tab', owner: 'fixture-chat' };
        await wait(
            async () =>
                (await controller.command({ type: 'position', ...scope, annotationId: selectionId }, target)).position
                    ?.y === 115
        );
        await snapshot('00-text-scrolled');
        await contents.executeJavaScript('window.scrollTo(0,0)');
        await wait(
            async () =>
                (await controller.command({ type: 'position', ...scope, annotationId: selectionId }, target)).position
                    ?.y === 155
        );
        await cancel();
        click(580, 260);
        await wait(visibleEditor);
        assert.equal(lastSelection.target.kind, 'element');
        assert.equal(lastSelection.pin.x, 576);
        await snapshot('00-edge');
        await cancel();
        if (physical) {
            const origin = parent.getContentBounds();
            execFileSync(helper, ['click', String(origin.x + 80), String(origin.y + 40 + 40)]);
        } else click(80, 40);
        await wait(visibleEditor);
        const empty = await snapshot('00-placeholder');
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").placeholder'),
            'Add a comment…'
        );
        if (physical) {
            const origin = parent.getContentBounds(),
                bounds = child().getBounds();
            execFileSync(helper, ['click', String(origin.x + bounds.x + 20), String(origin.y + bounds.y + 20)]);
            assert(parent.isFocused());
            execFileSync(helper, ['type', 'Please adjust the spacing']);
            assert(parent.isFocused());
        } else
            await child().webContents.executeJavaScript(
                `const input=document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Please adjust the spacing'); input.dispatchEvent(new Event('input',{bubbles:true}));`
            );
        await wait(
            async () =>
                await child().webContents.executeJavaScript(
                    'document.querySelector("textarea").value==="Please adjust the spacing"'
                )
        );
        const compact = await snapshot('01-new');
        assert.equal(empty.height, compact.height);
        const setText = text =>
            child().webContents.executeJavaScript(
                `(() => {const input=document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)}); input.dispatchEvent(new Event('input',{bubbles:true}));})()`
            );
        await setText('Please adjust the spacing\nKeep the heading aligned\nCheck the mobile size');
        const multiline = await snapshot('01-multiline');
        assert(multiline.height > compact.height, 'editor must grow for multiline comments');
        const footerBelowField = () =>
            child().webContents.executeJavaScript(`(() => {
                const field = document.querySelector('textarea').getBoundingClientRect();
                const save = document.querySelector('[aria-label="Save comment"]').getBoundingClientRect();
                return save.top >= field.bottom;
            })()`);
        assert(await footerBelowField(), 'multiline comment needs a separate footer');
        await setText('A long comment that wraps naturally across more than one line of the compact field.');
        await wait(footerBelowField);
        await snapshot('01-wrapped');
        await setText('Please adjust the spacing');
        child().webContents.sendInputEvent({ type: 'char', keyCode: ' ' });
        await wait(
            async () =>
                (await child().webContents.executeJavaScript('document.querySelector("textarea").value')).length ===
                'Please adjust the spacing'.length + 1
        );
        assert(await visibleEditor(), 'typing Space keeps composer visible');
        await setText('Please adjust the spacing');
        const shrunk = await snapshot('01-restored');
        assert.equal(shrunk.height, compact.height);
        assert.equal(
            await child().webContents.executeJavaScript(
                'document.activeElement === document.querySelector("textarea")'
            ),
            true
        );
        const hidden = () =>
            run(`document.querySelector('#real-page [data-native-surface]').style.visibility === 'hidden'`);
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] });
        await sleep(80);
        assert.equal(await hidden(), false);
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' });
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
        await sleep(80);
        assert.equal(await hidden(), false);
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
            'Please adjust the spacing'
        );
        if (physical) assert(parent.isFocused());
        assert.deepEqual(guest.getBounds(), { x: 0, y: 40, width: 600, height: 360 });
        await run('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Short page").click()');
        await sleep(250);
        await snapshot('02-short');
        await run('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Short page").click()');
        await sleep(200);
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`
        );
        await wait(async () => await run(`!!document.querySelector('[aria-label="Browser comment drafts"]')`));
        await sleep(150);
        contents.sendInputEvent({ type: 'mouseMove', x: 90, y: 30 });
        await wait(
            async () =>
                child()?.getVisible() &&
                (await child().webContents.executeJavaScript(
                    'document.querySelector("[role=tooltip]")?.textContent === "Please adjust the spacing"'
                ))
        );
        assert.equal(await child().webContents.executeJavaScript('!!document.querySelector("textarea")'), false);
        const previewBounds = await snapshot('03-preview');
        assert(previewBounds.width <= 320);
        contents.sendInputEvent({ type: 'mouseMove', x: 550, y: 300 });
        await wait(async () => !child());
        contents.sendInputEvent({ type: 'mouseMove', x: 90, y: 30 });
        await wait(async () => child()?.getVisible());
        click(90, 30);
        await wait(visibleEditor);
        await snapshot('03-saved');
        click(550, 300);
        await wait(async () => !child());
        click(90, 30);
        await wait(visibleEditor);
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
            'Please adjust the spacing'
        );
        await typeDraft('Unsaved saved edit');
        await sleep(100);
        click(550, 300);
        await sleep(150);
        assert(await visibleEditor());
        click(550, 300);
        await wait(async () => !child());
        click(90, 30);
        await wait(visibleEditor);
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
            'Please adjust the spacing'
        );

        assert(await footerBelowField(), 'editing always needs a separate footer');
        assert(
            await child().webContents.executeJavaScript(`(() => {
                const remove = document.querySelector('[aria-label="Remove comment"]');
                const cancel = [...document.querySelectorAll('button')].find(button => button.textContent === 'Cancel');
                const save = document.querySelector('[aria-label="Save comment"]');
                return remove.getBoundingClientRect().right < cancel.getBoundingClientRect().left &&
                    cancel.getBoundingClientRect().right < save.getBoundingClientRect().left;
            })()`),
            'editing footer must order Remove, Cancel, Save'
        );
        // A saved comment: Cancel keeps its stored evidence; Save replaces it with the dropped element's capture.
        const stored = async () =>
            JSON.parse(await run('JSON.stringify([...window.fixtureState.state.values()].flatMap(s=>s.annotations))'));
        const uploads = () => run('window.fixtureState.uploads.size');
        const [before] = await stored();
        const uploadsBefore = await uploads();
        const textOf = () => child().webContents.executeJavaScript('document.querySelector("textarea").value');
        pinDrag(90, 30, 330, 130);
        await wait(async () => lastSelection.retarget === true && lastSelection.annotationId === before.id);
        assert.equal(await textOf(), 'Please adjust the spacing');
        await snapshot('07-saved-rebound');
        await cancel();
        assert.deepEqual(await stored(), [before]);
        assert.equal(await uploads(), uploadsBefore);
        await wait(async () => (await positionOf(before.id))?.x === 80);
        click(90, 30);
        await wait(visibleEditor);
        pinDrag(90, 30, 330, 130);
        await wait(async () => lastSelection.retarget === true && lastSelection.target.rect?.x === 240);
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`
        );
        await wait(async () => (await stored())[0]?.target.rect?.x === 240);
        const [rebound] = await stored();
        assert.equal(rebound.comment, 'Please adjust the spacing');
        assert.notEqual(rebound.screenshotId, before.screenshotId, 'Save stores the fresh screenshot');
        assert.equal(await uploads(), uploadsBefore + 1);
        await wait(async () => !child());
        await wait(async () => (await positionOf(before.id))?.x === 320 && (await positionOf(before.id))?.y === 140);
        // Move it back to the button, and refuse a drop on the empty document.
        click(330, 130);
        await wait(visibleEditor);
        pinDrag(330, 130, 90, 30);
        await wait(async () => lastSelection.retarget === true && lastSelection.target.rect?.x === 20);
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`
        );
        await wait(async () => (await stored())[0]?.target.rect?.x === 20);
        await wait(async () => !child());
        click(90, 30);
        await wait(visibleEditor);
        const selectionsBefore = lastSelection;
        pinDrag(90, 30, 550, 300);
        await sleep(300);
        assert.equal(lastSelection, selectionsBefore, 'an invalid drop captures nothing');
        assert.equal((await positionOf(before.id))?.x, 80);
        assert(await visibleEditor());
        await cancel();

        // A region: its pin and the round opposite handle resize it in any direction, keeping the typed text.
        contents.sendInputEvent({ type: 'mouseDown', button: 'left', x: 450, y: 250, clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseMove', x: 520, y: 300, modifiers: ['leftbuttondown'] });
        contents.sendInputEvent({ type: 'mouseUp', button: 'left', x: 520, y: 300, clickCount: 1 });
        await wait(async () => (await visibleEditor()) && lastSelection.target.kind === 'regions');
        const regionId = lastSelection.annotationId;
        await typeDraft('Region text');
        const regionWindow = child();
        pinDrag(530, 290, 560, 330);
        await wait(async () => lastSelection.retarget === true && lastSelection.target.rects[0].width === 100);
        assert.deepEqual(lastSelection.target.rects, [{ x: 450, y: 250, width: 100, height: 90 }]);
        assert.equal(lastSelection.annotationId, regionId);
        assert.equal((await positionOf(regionId))?.x, 550);
        await snapshot('08-region-pin-resized');
        // The handle at the opposite corner crosses past the pin horizontally.
        pinDrag(451, 251, 300, 321);
        await wait(async () => lastSelection.target.rects[0].x === 299);
        assert.deepEqual(lastSelection.target.rects, [{ x: 299, y: 320, width: 251, height: 20 }]);
        assert.equal((await positionOf(regionId))?.x, 550);
        assert.equal(child(), regionWindow);
        assert.equal(await textOf(), 'Region text');
        assert(
            nativeImage
                .createFromDataURL(lastSelection.image)
                .toBitmap()
                .includes(Buffer.from([248, 106, 109, 255])),
            'the fresh region capture is marked'
        );
        await snapshot('09-region-handle-resized');
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`
        );
        await wait(async () => (await stored()).some(item => item.id === regionId));
        assert.deepEqual((await stored()).find(item => item.id === regionId).target, lastSelection.target);
        await wait(async () => !child());
        click(560, 330);
        await wait(visibleEditor);
        await child().webContents.executeJavaScript(
            'document.querySelector(\'[aria-label="Remove comment"]\').click()'
        );
        await wait(async () => !(await stored()).some(item => item.id === regionId));
        await wait(async () => !child());

        // A text pin moves only visually: its selected range and capture stay.
        contents.sendInputEvent({ type: 'mouseDown', x: 25, y: 110, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseMove', x: 110, y: 155, modifiers: ['leftbuttondown'] });
        contents.sendInputEvent({ type: 'mouseUp', x: 110, y: 155, button: 'left', clickCount: 1 });
        await wait(async () => (await visibleEditor()) && lastSelection.target.kind === 'text');
        const textSelection = lastSelection;
        pinDrag(120, 145, 200, 220);
        await wait(async () => (await positionOf(textSelection.annotationId))?.x === 190);
        await sleep(200);
        assert.equal(lastSelection, textSelection, 'a text pin drag captures nothing');
        assert(await contents.executeJavaScript('getSelection().toString().length>10'));
        await cancel();
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        click(90, 30);
        await wait(visibleEditor);

        darkTheme = true;
        await run('document.documentElement.classList.add("dark")');
        await sleep(300);
        await snapshot('04-dark-saved');
        await cancel();
        click(330, 120);
        await wait(visibleEditor);
        assert(
            nativeImage
                .createFromDataURL(lastSelection.image)
                .toBitmap()
                .includes(Buffer.from([250, 138, 140, 255]))
        );
        await snapshot('05-dark-new');
        await cancel();
        darkTheme = false;
        await run('document.documentElement.classList.remove("dark")');
        click(90, 30);
        await wait(visibleEditor);
        assert.equal(
            await child().webContents.executeJavaScript('document.querySelector("textarea").value'),
            'Please adjust the spacing'
        );
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`
        );
        await wait(async () => !(await run('!!document.querySelector("#real-page [data-native-surface]")')));
        click(90, 30);
        await wait(visibleEditor);
        await run('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Switch chat").click()');
        await wait(async () => !(await run('!!document.querySelector("#real-page [data-native-surface]")')));
        assert.equal(
            await contents.executeJavaScript('document.body.textContent.includes("Please adjust the spacing")'),
            false
        );
        assert.equal(
            await contents.executeJavaScript(
                'typeof window.annotationSurface==="undefined" && typeof window.desktop==="undefined"'
            ),
            true
        );
        await run(`document.querySelector('[aria-label="Browser comments"]').click()`);
        await sleep(250);
        await run('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Show footer").click()');
        await run(`document.querySelector('[aria-label="Browser comments"]').click()`);
        await sleep(150);
        assert.equal(child(), undefined, 'empty annotation mode must have no footer');
        const beforeFooter = guest.getBounds();
        click(80, 40);
        await wait(visibleEditor);
        await typeDraft('Footer comment');
        await child().webContents.executeJavaScript(
            `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`
        );
        const surfaces = () =>
            parent.contentView.children.filter(
                view =>
                    view.webContents &&
                    !view.webContents.isDestroyed() &&
                    view.getVisible() &&
                    view.webContents.getURL().includes('annotation-overlay.html')
            );
        await wait(
            async () =>
                surfaces().length === 1 &&
                (await surfaces()[0].webContents.executeJavaScript(
                    `document.querySelector('[aria-label="Browser comment actions"]')?.textContent.includes('1 comment')`
                ))
        );
        const footer = surfaces()[0];
        const footerBounds = footer.getBounds();
        await snapshot('06-footer');
        assert.deepEqual(guest.getBounds(), beforeFooter);
        assert(
            footerBounds.y >= beforeFooter.y &&
                footerBounds.y + footerBounds.height <= beforeFooter.y + beforeFooter.height
        );
        assert(footerBounds.width < beforeFooter.width);
        click(90, 30);
        await wait(
            async () =>
                surfaces().length === 2 &&
                (await surfaces().at(-1).webContents.executeJavaScript('!!document.querySelector("textarea")'))
        );
        assert.equal(surfaces()[0], footer, 'footer and editor must coexist with the editor on top');
        await surfaces()
            .at(-1)
            .webContents.executeJavaScript(
                `document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`
            );
        await wait(() => surfaces().length === 1);
        await footer.webContents.executeJavaScript(
            `Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Discard').click()`
        );
        await wait(() => surfaces().length === 0);
        assert.deepEqual(guest.getBounds(), beforeFooter);
        console.log(
            'Verified floating comment footer, no zero-count surface, simultaneous editor and footer, and discard without resizing the native page'
        );
        console.log(
            'Verified actual BrowserAnnotations React editor and toolbar, saving and editing marker, short viewport, chat switch, guest privacy and unchanged page bounds'
        );
    } finally {
        contents.close();
        parent.destroy();
    }
}

app.whenReady().then(async () => {
    const { BrowserAnnotationController } = require(path.join(directory, 'annotations.cjs'));
    const window = new BrowserWindow({
        show: false,
        width: 600,
        height: 500,
        webPreferences: { sandbox: true, contextIsolation: true },
    });
    const contents = window.webContents;
    try {
        await contents.loadFile(path.join(directory, 'page.html'));
        const delivered = [];
        const controller = new BrowserAnnotationController(event => {
            delivered.push(event);
        });
        const target = { contents, valid: () => !contents.isDestroyed(), visible: () => true };
        const scope = { tabId: 'tab', owner: 'chat-a' };
        const scopeB = { tabId: 'tab', owner: 'chat-b' };
        const scoped = async (ownerScope, type, extra) => {
            const result = await controller.command({ type, ...ownerScope, ...extra }, target);
            if (type !== 'poll') return result;
            // Poll acts only as a queue barrier in this test: production delivery is the pushed event.
            const index = delivered.findIndex(
                event => event.owner === ownerScope.owner && event.tabId === ownerScope.tabId
            );
            return index >= 0 ? delivered.splice(index, 1)[0].result : result;
        };
        const command = (type, extra) => scoped(scope, type, extra);
        const other = (type, extra) => scoped(scopeB, type, extra);
        const mouse = (type, x, y, shift = false) => {
            const blocked = controller.pointer(
                contents,
                { type, x, y, button: 'left', modifiers: shift ? ['shift'] : [] },
                1
            );
            if (type !== 'mouseMove') assert.equal(blocked, true);
        };
        const click = (x, y) => {
            mouse('mouseDown', x, y);
            mouse('mouseUp', x, y);
        };
        const drag = (x, y, x2, y2, shift = false) => {
            mouse('mouseDown', x, y, shift);
            mouse('mouseMove', x2, y2, shift);
            mouse('mouseUp', x2, y2, shift);
        };
        assert.equal((await command('start')).active, true);
        click(80, 40);
        const deadline = Date.now() + 3000;
        while (!delivered.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(delivered.length, 1, 'native selection must capture and push without any renderer poll');
        assert.equal(delivered[0].owner, scope.owner);
        const element = delivered.shift().result.selection;
        assert.equal(element.target.kind, 'element');
        assert.equal(element.target.rect.x, 20);
        assert.equal(element.page.document.kind, 'local-file');
        assert.equal(nativeImage.createFromDataURL(element.image).isEmpty(), false);
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        // Exercise Electron's actual before-mouse-event route in the isolated window.
        let nativeEvents = 0;
        let fit = 1;
        const beforeMouse = (event, input) => {
            nativeEvents++;
            if (controller.pointer(contents, input, fit)) event.preventDefault();
        };
        contents.on('before-mouse-event', beforeMouse);
        contents.sendInputEvent({ type: 'mouseMove', x: 22, y: 22 });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(
            await contents.executeJavaScript('getComputedStyle(document.querySelector("button")).color'),
            'rgb(0, 0, 0)'
        );
        assert.equal(
            await contents.executeJavaScript('getComputedStyle(document.querySelector("button")).cursor'),
            'pointer'
        );
        await command('dismiss');
        contents.sendInputEvent({ type: 'mouseMove', x: 30, y: 110 });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(await contents.executeJavaScript('getComputedStyle(document.querySelector("p")).cursor'), 'none');
        nativeEvents = 0;
        contents.sendInputEvent({ type: 'mouseDown', x: 80, y: 40, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x: 80, y: 40, button: 'left', clickCount: 1 });
        await new Promise(resolve => setTimeout(resolve, 100));
        contents.removeListener('before-mouse-event', beforeMouse);
        assert.equal(nativeEvents, 2);
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 0);
        assert.equal((await command('poll')).selection?.target.kind, 'element');
        console.log('Verified Electron before-mouse-event dispatch, website hover/cursor and click suppression');
        const saved = {
            version: 1,
            id: 'saved-a',
            owner: { draftId: scope.owner, projectId: 'p' },
            comment: 'Button',
            page: element.page,
            viewport: element.viewport,
            target: element.target,
            screenshotId: 'img',
        };
        assert.equal((await command('bind', { sequence: element.sequence, annotationId: saved.id })).active, true);
        await command('dismiss');
        await command('markers', { markers: [saved] });
        click(90, 30);
        const clickedMarker = await command('poll');
        assert.equal(clickedMarker.markerId, 'saved-a');
        assert.deepEqual(clickedMarker.markerAnchor, { x: 80, y: 40, viewport: element.viewport });
        await other('start');
        await other('markers', { markers: [] });
        click(90, 30);
        assert.equal((await other('poll')).markerId, undefined);
        await command('start');
        await command('markers', { markers: [saved] });
        click(90, 30);
        assert.equal((await command('poll')).markerId, 'saved-a');

        await command('dismiss');
        drag(245, 40, 270, 65, true);
        const region = (await command('poll')).selection;
        assert.equal(region.target.kind, 'regions');
        await command('dismiss');
        drag(300, 100, 340, 140, true);
        const regions = (await command('poll')).selection;
        assert.equal(regions.target.kind, 'regions');
        assert.equal(regions.target.rects.length, 1);
        const { readAnnotationEvidence, equivalentAnnotationEvidence, groupedAnnotationPng } = require(
            path.join(directory, 'evidence.cjs')
        );
        const evidenceOf = selection => readAnnotationEvidence(Buffer.from(selection.image.split(',')[1], 'base64'));
        const elementEvidence = evidenceOf(element);
        const regionEvidence = evidenceOf(regions);
        assert.ok(elementEvidence, 'real Electron PNG retains bounded clean evidence');
        assert.ok(regionEvidence);
        assert.equal(
            equivalentAnnotationEvidence(elementEvidence, regionEvidence),
            true,
            'historical selections on unchanged page retain equal selected pixels without guest marks'
        );
        const merged = groupedAnnotationPng([
            { evidence: elementEvidence, number: 1 },
            { evidence: regionEvidence, number: 2 },
        ]);
        assert.equal(nativeImage.createFromBuffer(merged).isEmpty(), false);
        await command('dismiss');
        drag(25, 110, 110, 155);
        const groupedText = (await command('poll')).selection;
        assert.equal(groupedText.target.kind, 'text');
        const textEvidence = evidenceOf(groupedText);
        assert.ok(textEvidence);
        assert.equal(equivalentAnnotationEvidence(elementEvidence, textEvidence), true);
        assert.equal(equivalentAnnotationEvidence(regionEvidence, textEvidence), true);
        assert.equal(
            nativeImage
                .createFromBuffer(
                    groupedAnnotationPng([
                        { evidence: elementEvidence, number: 1 },
                        { evidence: textEvidence, number: 2 },
                        { evidence: regionEvidence, number: 3 },
                    ])
                )
                .isEmpty(),
            false
        );
        console.log('Verified real historical element/text/region evidence equivalence and fresh grouped PNG');
        assert.notEqual(region.annotationId, regions.annotationId);
        const regionSaved = {
            ...saved,
            id: regions.annotationId,
            comment: 'Regions',
            target: regions.target,
            viewport: regions.viewport,
        };
        await command('dismiss');
        await command('markers', { markers: [regionSaved] });
        click(350, 130);
        assert.equal((await command('poll')).markerId, regionSaved.id);
        window.setSize(640, 500);
        await new Promise(resolve => setTimeout(resolve, 100));
        await command('dismiss');
        click(350, 130);
        assert.equal((await command('poll')).markerId, undefined);
        window.setSize(600, 500);
        await new Promise(resolve => setTimeout(resolve, 100));
        await command('dismiss');
        click(350, 130);
        assert.equal((await command('poll')).markerId, regionSaved.id);
        await command('markers', { markers: [saved] });

        await command('dismiss');
        drag(25, 110, 110, 155);
        const text = (await command('poll')).selection;
        assert.equal(text.target.kind, 'text');
        assert.ok(evidenceOf(text), 'text capture retains clean historical evidence');
        assert(text.target.rects.length > 1);
        assert(text.target.text.length > 10);
        assert.equal(await contents.executeJavaScript('getSelection().toString()'), text.target.text);
        await other('start');
        assert.equal(await contents.executeJavaScript('getSelection().toString()'), '');
        await command('start');
        await command('markers', { markers: [saved] });
        drag(25, 110, 110, 155);
        assert.equal((await command('poll')).selection.target.kind, 'text');
        assert.equal(controller.space(contents, true), true);
        assert.equal((await command('poll')).suspended, undefined);
        await command('dismiss');
        controller.space(contents, true);
        assert.equal((await command('poll')).suspended, true);
        assert.equal(controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 80, y: 40 }, 1), false);
        await command('dismiss');
        contents.on('before-mouse-event', beforeMouse);
        contents.sendInputEvent({ type: 'mouseDown', x: 80, y: 40, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x: 80, y: 40, button: 'left', clickCount: 1 });
        await new Promise(resolve => setTimeout(resolve, 100));
        contents.removeListener('before-mouse-event', beforeMouse);
        assert.equal(await contents.executeJavaScript('window.clicks||0'), 1);
        await contents.executeJavaScript('getSelection().selectAllChildren(document.querySelector("p"))');
        const ordinary = await contents.executeJavaScript('getSelection().toString()');
        assert(ordinary.length > 10);
        await command('stop');
        assert.equal(await contents.executeJavaScript('getSelection().toString()'), ordinary);
        await command('start');
        // Main only watches Space, as the browser does: a press it handled would lose its release in Chromium.
        // The guest keeps the key from the site instead.
        const watchSpace = (_event, input) => {
            if (input.code === 'Space') controller.space(contents, input.type === 'keyDown');
        };
        contents.on('before-input-event', watchSpace);
        await contents.executeJavaScript(
            'window.siteSpace=0;document.addEventListener("keydown",e=>{if(e.code==="Space")siteSpace++})'
        );
        await command('poll');
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal((await command('poll')).suspended, true);
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal((await command('poll')).suspended, false);
        assert.equal(await contents.executeJavaScript('window.siteSpace'), 0);
        contents.removeListener('before-input-event', watchSpace);
        await contents.executeJavaScript('getSelection().removeAllRanges()');
        await command('dismiss');
        await contents.executeJavaScript('document.body.append(document.createElement("div"))');
        await command('markers', { markers: [saved] });
        click(90, 30);
        assert.equal((await command('poll')).markerId, saved.id);
        await contents.executeJavaScript(
            'document.querySelector("button").replaceWith(document.querySelector("button").cloneNode(true))'
        );
        await command('dismiss');
        await command('markers', { markers: [saved] });
        click(90, 30);
        assert.equal((await command('poll')).markerId, undefined);
        await command('markers', { markers: [] });
        await command('dismiss');
        contents.setZoomFactor(1.25);
        await new Promise(resolve => setTimeout(resolve, 100));
        click(100, 50);
        const zoomed = (await command('poll')).selection;
        assert.equal(zoomed.target.kind, 'element');
        assert.equal(zoomed.target.rect.x, 20);
        assert.equal(nativeImage.createFromDataURL(zoomed.image).isEmpty(), false);
        contents.setZoomFactor(1);
        await new Promise(resolve => setTimeout(resolve, 100));
        await command('dismiss');
        const originalSize = window.getContentSize();
        window.setContentSize(500, 400);
        contents.debugger.attach('1.3');
        await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
            width: 1000,
            height: 800,
            deviceScaleFactor: 1,
            mobile: false,
            scale: 0.5,
        });
        await new Promise(resolve => setTimeout(resolve, 100));
        fit = 0.5;
        contents.on('before-mouse-event', beforeMouse);
        contents.sendInputEvent({ type: 'mouseDown', x: 40, y: 20, button: 'left', clickCount: 1 });
        contents.sendInputEvent({ type: 'mouseUp', x: 40, y: 20, button: 'left', clickCount: 1 });
        await new Promise(resolve => setTimeout(resolve, 100));
        contents.removeListener('before-mouse-event', beforeMouse);
        const fitted = (await command('poll')).selection;
        assert.equal(fitted.target.kind, 'element');
        assert.equal(fitted.target.rect.x, 20);
        assert.equal(fitted.viewport.width, 1000);
        assert.equal(nativeImage.createFromDataURL(fitted.image).isEmpty(), false);
        await contents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
        contents.debugger.detach();
        window.setContentSize(...originalSize);
        fit = 1;
        await new Promise(resolve => setTimeout(resolve, 100));
        await command('dismiss');
        await contents.executeJavaScript(`const shadowHost=document.createElement('div');
            shadowHost.style.cssText='position:absolute;left:260px;top:240px;width:100px;height:40px';
            shadowHost.attachShadow({mode:'open'}).innerHTML='<span>Shadow text</span>';
            document.body.append(shadowHost);
            const canvas=document.createElement('canvas');
            canvas.style.cssText='position:absolute;left:260px;top:300px;width:100px;height:40px';
            document.body.append(canvas);`);
        click(290, 255);
        assert.equal((await command('poll')).selection.target.kind, 'element');
        await command('dismiss');
        click(290, 315);
        assert.equal((await command('poll')).selection.target.kind, 'element');
        await command('dismiss');
        await contents.executeJavaScript(`document.body.style.height='1200px';
            const lower=document.createElement('div');
            lower.style.cssText='position:absolute;left:20px;top:660px;width:100px;height:30px;background:lime';
            document.body.append(lower);
            window.scrollTo(0,500);`);
        await new Promise(resolve => setTimeout(resolve, 100));
        click(50, 175);
        const scrolled = (await command('poll')).selection;
        assert.equal(scrolled.target.kind, 'element');
        assert.equal(scrolled.target.rect.y, 160);
        await command('dismiss');
        await contents.executeJavaScript('window.scrollTo(0,0)');
        await new Promise(resolve => setTimeout(resolve, 100));
        await contents.executeJavaScript(`const embedded = document.createElement('iframe');
            embedded.src='data:text/html,<button>Separate origin</button>';
            embedded.style.cssText='position:absolute;left:440px;top:20px;width:100px;height:100px';
            document.body.append(embedded);`);
        click(80, 40);
        assert.equal((await command('poll')).reason, 'sensitive-surface');
        console.log(
            'Verified Space passes a site click, real browser scroll/resize/zoom/fitting, shadow-host/canvas element picking and sensitive frame refusal'
        );
        controller.resetDocument(contents);
        assert.equal((await command('poll')).active, false);
        console.log(
            'Verified native capture, element/text/single-region selection, switch isolation, Space and stale marker invalidation in hidden Electron'
        );
        if (process.env.CLOWDY_ANNOTATION_CHECK_CAPTURE_FILE)
            writeFileSync(process.env.CLOWDY_ANNOTATION_CHECK_CAPTURE_FILE, JSON.stringify([element, groupedText]), {
                mode: 0o600,
            });
        await checkTrustedSurface();
        if (process.env.CLOWDY_ANNOTATION_REAL_SHOTS) await checkRealComposer();
        window.destroy();
        app.exit(0);
    } catch (error) {
        console.error(error);
        window.destroy();
        app.exit(1);
    }
});
