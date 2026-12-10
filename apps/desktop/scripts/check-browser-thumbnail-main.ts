import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { app, BrowserWindow, nativeImage } from 'electron';

import { captureBrowserScreenshot } from '../src/main/browser/browserScreenshot';

import type { BrowserAgentLease } from '../src/main/browser/browserAgentLease';

void app
    .whenReady()
    .then(async () => {
        app.setActivationPolicy('accessory');
        const server = createServer((_request, response) => {
            response.setHeader('Content-Type', 'text/html');
            response.end(`<body style="margin:0;background:beige"><script>
            requestAnimationFrame(() => {
                document.body.style.background = 'rgb(12,180,70)';
                document.body.textContent = 'Rendered local fixture';
            });
        </script>`);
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
