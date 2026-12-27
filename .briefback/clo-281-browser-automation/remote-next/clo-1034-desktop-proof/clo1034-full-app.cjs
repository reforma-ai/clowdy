const { app } = require('electron');
const { join } = require('node:path');
const { renameSync, writeFileSync } = require('node:fs');
const config = JSON.parse(process.env.CLO1034_BOOT_CONFIG);
app.setPath('userData', config.profile);
app.setName('Clowdy Isolated Browser Check');
app.dock?.hide();
app.setActivationPolicy?.('accessory');
let started = false;
app.on('browser-window-created', (_event, window) => {
    window.setFocusable(false);
    window.setIgnoreMouseEvents(true);
    window.setOpacity(0);
    window.setSkipTaskbar(true);
    window.webContents.on('did-finish-load', () => {
        if (started || !window.webContents.getURL().startsWith('app://clowdy')) return;
        started = true;
        setTimeout(async () => {
            try {
                const workspace = await window.webContents.executeJavaScript(`(async () => {
                    const deadline = Date.now() + 6000;
                    while (!document.querySelector('#root')?.childElementCount) {
                        if (Date.now() >= deadline) throw new Error('The Desktop renderer did not mount');
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    const args = ${JSON.stringify(config.selection)};
                    const binding = await window.desktop.backends.ensureWorkspace(args);
                    await window.desktop.browser.setPanelContext(${JSON.stringify(config.panel)});
                    return binding;
                })()`);
                const file = join(config.profile, 'fixture-workspace.json');
                writeFileSync(file + '.tmp', JSON.stringify(workspace), { mode: 0o600 });
                renameSync(file + '.tmp', file);
            } catch (error) {
                writeFileSync(join(config.profile, 'fixture-error.txt'), String(error), { mode: 0o600 });
            }
        }, 500);
    });
});
process.stdin.setEncoding('utf8');
process.stdin.on('data', data => {
    if (data.includes('quit')) app.quit();
});
require('./dist/main/index.cjs');
