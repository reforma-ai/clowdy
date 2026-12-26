/** Dedicated hidden Electron process with its own temporary profile; no real desktop preload. */
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const { performance } = require('node:perf_hooks');

app.setPath('userData', process.env.REMOTE_UI_PROFILE);
app.commandLine.appendSwitch('force-prefers-reduced-motion');
const errors = [];
const deadline = setTimeout(() => {
    console.error('Scratch renderer startup timed out');
    app.exit(2);
}, 45000);
app.whenReady()
    .then(async () => {
        const mainReadyMs = performance.now();
        const window = new BrowserWindow({
            show: false,
            width: 1440,
            height: 900,
            webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
        });
        window.webContents.on('console-message', event => {
            if (event.level === 'error') errors.push(event.message);
        });
        window.webContents.on('render-process-gone', (_event, detail) => {
            console.error('Scratch renderer exited', JSON.stringify(detail));
            app.exit(3);
        });
        const navigationAt = performance.now();
        await window.loadURL(process.env.REMOTE_UI_URL);
        let result;
        for (;;) {
            result = await window.webContents.executeJavaScript('window.__remoteUiResult ?? null');
            if (result) break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        const resultAt = performance.now();
        console.log(
            'REMOTE_UI_RESULT ' +
                JSON.stringify({
                    ...result,
                    mainReadyMs,
                    mainBootToUsableMs: resultAt,
                    navigationWallMs: resultAt - navigationAt,
                    errors,
                })
        );
        if (process.env.REMOTE_UI_PNG) {
            const image = await window.webContents.capturePage();
            writeFileSync(process.env.REMOTE_UI_PNG, image.toPNG());
        }
        clearTimeout(deadline);
        app.exit(errors.length ? 4 : 0);
    })
    .catch(error => {
        console.error(error);
        app.exit(1);
    });
