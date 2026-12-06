const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, nativeImage } = require('electron');
const directory = process.env.CLOWDY_ANNOTATION_CHECK_DIR;
if (!directory) throw new Error('Missing isolated annotation check directory');
app.setPath('userData', path.join(directory, 'profile'));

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
        const controller = new BrowserAnnotationController(event => delivered.push(event));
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
            'rgb(255, 0, 0)'
        );
        assert.match(
            await contents.executeJavaScript('getComputedStyle(document.querySelector("button")).cursor'),
            /data:image\/svg\+xml.*1 19, default/
        );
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
        click(25, 25);
        assert.equal((await command('poll')).markerId, 'saved-a');
        await other('start');
        await other('markers', { markers: [] });
        click(25, 25);
        assert.equal((await other('poll')).markerId, undefined);
        await command('start');
        await command('markers', { markers: [saved] });
        click(25, 25);
        assert.equal((await command('poll')).markerId, 'saved-a');

        await command('dismiss');
        drag(245, 40, 270, 65, true);
        const region = (await command('poll')).selection;
        assert.equal(region.target.kind, 'regions');
        drag(300, 100, 340, 140, true);
        const regions = (await command('poll')).selection;
        assert.equal(regions.target.kind, 'regions');
        assert.equal(regions.target.rects.length, 2);
        const regionSaved = {
            ...saved,
            id: regions.annotationId,
            comment: 'Regions',
            target: regions.target,
            viewport: regions.viewport,
        };
        await command('dismiss');
        await command('markers', { markers: [regionSaved] });
        click(248, 43);
        assert.equal((await command('poll')).markerId, regionSaved.id);
        window.setSize(640, 500);
        await new Promise(resolve => setTimeout(resolve, 100));
        click(248, 43);
        assert.equal((await command('poll')).markerId, undefined);
        window.setSize(600, 500);
        await new Promise(resolve => setTimeout(resolve, 100));
        click(248, 43);
        assert.equal((await command('poll')).markerId, regionSaved.id);
        await command('markers', { markers: [saved] });

        await command('dismiss');
        drag(25, 110, 110, 155);
        const text = (await command('poll')).selection;
        assert.equal(text.target.kind, 'text');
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
        await contents.executeJavaScript('getSelection().removeAllRanges()');
        await command('dismiss');
        await contents.executeJavaScript('document.body.append(document.createElement("div"))');
        await command('markers', { markers: [saved] });
        click(25, 25);
        assert.equal((await command('poll')).markerId, saved.id);
        await contents.executeJavaScript(
            'document.querySelector("button").replaceWith(document.querySelector("button").cloneNode(true))'
        );
        await command('markers', { markers: [saved] });
        click(25, 25);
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
            'Verified native capture, element/text/multi-region selection, switch isolation, Space and stale marker invalidation in hidden Electron'
        );
        if (process.env.CLOWDY_ANNOTATION_CHECK_CAPTURE_FILE)
            writeFileSync(process.env.CLOWDY_ANNOTATION_CHECK_CAPTURE_FILE, JSON.stringify([element, text]), {
                mode: 0o600,
            });
        window.destroy();
        app.exit(0);
    } catch (error) {
        console.error(error);
        window.destroy();
        app.exit(1);
    }
});
