import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { app, BaseWindow, BrowserWindow, nativeImage, View, WebContentsView } from 'electron';

import { captureBrowserScreenshot } from '../src/main/browser/browserScreenshot';

import type { BrowserAgentLease } from '../src/main/browser/browserAgentLease';

void app
    .whenReady()
    .then(async () => {
        app.setActivationPolicy('accessory');
        const server = createServer((request, response) => {
            response.setHeader('Content-Type', 'text/html');
            if (request.url === '/zoomed-clip') {
                response.end(`<body style="margin:0;width:3000px;height:3000px;background:rgb(200,10,10)">
                        <div style="position:absolute;left:300px;top:1300px;width:200px;height:100px;background:rgb(12,180,70)"></div>
                    </body>`);
                return;
            }
            response.end(`<body style="margin:0;background:beige"><script>
            requestAnimationFrame(() => {
                document.body.style.background = 'rgb(12,180,70)';
                document.body.textContent = 'Rendered local fixture';
            });
        </script></body>`);
        }).listen(0, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', resolve));
        const address = server.address();
        assert(address && typeof address !== 'string');
        const window = new BrowserWindow({
            show: false,
            x: -3000,
            y: 0,
            width: 600,
            height: 400,
            focusable: false,
            webPreferences: { backgroundThrottling: false },
        });
        window.setOpacity(0);
        window.setIgnoreMouseEvents(true);
        window.showInactive();
        const contents = window.webContents;
        contents.debugger.attach('1.3');
        const lease = {
            contents,
            contextGeneration: 1,
            snapshot: { generation: 1 },
            view: {},
            tab: 'fixture',
        } as unknown as BrowserAgentLease;
        try {
            const ordinaryImage = nativeImage.createFromBuffer(
                Buffer.from(
                    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
                    'base64'
                )
            );
            const ordinaryLease = {
                ...lease,
                contents: {
                    capturePage: async () => ordinaryImage,
                    debugger: {
                        sendCommand: async () => {
                            throw new Error('Unexpected compositor capture');
                        },
                    },
                    getURL: () => 'https://fixture.test/',
                    getTitle: () => 'Fixture',
                },
            } as unknown as BrowserAgentLease;
            const ordinary = await captureBrowserScreenshot(ordinaryLease, { type: 'screenshot' }, () => {});
            assert.equal(ordinary.image?.data, ordinaryImage.toPNG().toString('base64'));
            ordinaryLease.contents.capturePage = async () => {
                throw new Error('UnknownVizError');
            };
            await assert.rejects(
                captureBrowserScreenshot(ordinaryLease, { type: 'screenshot' }, () => {}),
                /UnknownVizError/
            );
            ordinaryLease.contents.capturePage = async () => {
                ordinaryLease.contextGeneration = 'changed';
                throw new Error('UnknownVizError');
            };
            await assert.rejects(
                captureBrowserScreenshot(ordinaryLease, { type: 'screenshot' }, () => {}, true),
                /Page changed during capture/
            );
            console.log('Ordinary native capture retained; fallback refuses a changed page');
            for (let index = 0; index < 4; index++) {
                const url: string = `http://127.0.0.1:${address.port}/${index}`;
                await contents.loadURL(url);
                const result = await captureBrowserScreenshot(lease, { type: 'screenshot' }, () => {}, true);
                assert.equal(result.url, url);
                assert(result.image);
                const image = nativeImage.createFromBuffer(Buffer.from(result.image.data, 'base64'));
                const pixel = [...image.toBitmap().subarray(0, 4)];
                // NativeImage bitmaps use BGRA; tolerate color profile rounding.
                assert(
                    Math.abs(pixel[0] - 70) < 4 && Math.abs(pixel[1] - 180) < 4 && Math.abs(pixel[2] - 12) < 4,
                    `Expected rendered green page, got ${pixel}`
                );
                console.log(`Navigation ${index}: rendered green viewport pixels, fixture URL retained`);
            }

            const previewWindow = new BaseWindow({
                show: false,
                x: -3000,
                y: 0,
                width: 800,
                height: 950,
                focusable: false,
            });
            previewWindow.setOpacity(0);
            previewWindow.setIgnoreMouseEvents(true);
            previewWindow.showInactive();
            const container = new View();
            const mask = new View();
            mask.setBackgroundBlur(0);
            mask.setBorderRadius(12);
            const previewView = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
            previewWindow.contentView.addChildView(container);
            container.addChildView(mask);
            mask.addChildView(previewView);
            const scale = 268 / 698;
            container.setBounds({ x: 10, y: 10, width: 268, height: 167 });
            mask.setBounds({ x: 0, y: 0, width: 268, height: 167 });
            previewView.setBounds({ x: 0, y: 0, width: 268, height: Math.floor(894 * scale) });
            try {
                const previewContents = previewView.webContents;
                await previewContents.loadURL(`http://127.0.0.1:${address.port}/preview`);
                previewContents.debugger.attach('1.3');
                await previewContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
                    width: 698,
                    height: 894,
                    deviceScaleFactor: 2,
                    mobile: false,
                    scale,
                    screenWidth: 698,
                    screenHeight: 894,
                    positionX: 0,
                    positionY: 0,
                });
                await new Promise(resolve => setTimeout(resolve, 250));
                const previewLease = {
                    contents: previewContents,
                    contextGeneration: 1,
                    snapshot: { generation: 1 },
                    view: { agentInputScale: () => scale },
                    tab: 'preview',
                } as unknown as BrowserAgentLease;
                const previewShot = await captureBrowserScreenshot(
                    previewLease,
                    { type: 'screenshot' },
                    () => {},
                    true
                );
                assert(previewShot.image);
                const previewImage = nativeImage.createFromBuffer(Buffer.from(previewShot.image.data, 'base64'));
                const previewSize = previewImage.getSize();
                assert.equal(previewSize.width, 1396);
                assert.equal(previewSize.height, 1788);
                const previewBitmap = previewImage.toBitmap();
                const offset =
                    (Math.floor(previewSize.height * 0.9) * previewSize.width + Math.floor(previewSize.width * 0.9)) *
                    4;
                const bottomRight = [...previewBitmap.subarray(offset, offset + 4)];
                assert(
                    Math.abs(bottomRight[0] - 70) < 4 &&
                        Math.abs(bottomRight[1] - 180) < 4 &&
                        Math.abs(bottomRight[2] - 12) < 4,
                    `Expected full-frame green preview capture at bottom-right, got ${bottomRight}`
                );
                console.log('Scaled preview capture fills full 1396x1788 frame without top-left shrink');

                await previewContents.loadURL(`http://127.0.0.1:${address.port}/zoomed-clip`);
                previewContents.setZoomFactor(1.5);
                await previewContents.executeJavaScript('window.scrollTo(100, 1000)');
                await new Promise(resolve => setTimeout(resolve, 250));
                const zoomedClip = await captureBrowserScreenshot(
                    previewLease,
                    { type: 'screenshot', clip: { x: 200, y: 300, width: 200, height: 100 } },
                    () => {}
                );
                assert(zoomedClip.image);
                const clipImage = nativeImage.createFromBuffer(Buffer.from(zoomedClip.image.data, 'base64'));
                const clipSize = clipImage.getSize();
                assert.equal(clipSize.width, 600);
                assert.equal(clipSize.height, 300);
                const clipBitmap = clipImage.toBitmap();
                for (const [fx, fy] of [
                    [0.05, 0.05],
                    [0.5, 0.5],
                    [0.95, 0.95],
                ]) {
                    const idx =
                        (Math.floor(clipSize.height * fy) * clipSize.width + Math.floor(clipSize.width * fx)) * 4;
                    const pixel = [...clipBitmap.subarray(idx, idx + 4)];
                    assert(
                        Math.abs(pixel[0] - 70) < 4 && Math.abs(pixel[1] - 180) < 4 && Math.abs(pixel[2] - 12) < 4,
                        `Expected green zoomed scrolled clip at (${fx}, ${fy}), got ${pixel}`
                    );
                }
                console.log('Zoomed scrolled scaled clip captured full 600x300 green box');
            } finally {
                previewWindow.destroy();
            }
        } finally {
            window.destroy();
            server.close();
        }
        app.exit(0);
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
