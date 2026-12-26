// Isolated fixture Electron window. Never starts a daemon or loads the user's data.
// CLOWDY_UI_BENCH_URL=http://127.0.0.1:5396/?fixtures=static&chat=c-1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .briefback/runtime-speedup/tools/ui-window.cjs
const { app, BrowserWindow } = require('electron');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const profile = mkdtempSync(join(tmpdir(), 'clowdy-ui-bench-'));
app.setPath('userData', profile);
for (const flag of [
    'disable-renderer-backgrounding',
    'disable-background-timer-throttling',
    'disable-backgrounding-occluded-windows',
])
    app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('remote-debugging-port', process.env.CLOWDY_UI_BENCH_PORT ?? '9398');
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        width: 1440,
        height: 900,
        show: true,
        webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true },
    });
    await window.loadURL(process.env.CLOWDY_UI_BENCH_URL ?? 'http://127.0.0.1:5396/?fixtures=static&chat=c-1');
});
app.on('window-all-closed', () => app.quit());
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
