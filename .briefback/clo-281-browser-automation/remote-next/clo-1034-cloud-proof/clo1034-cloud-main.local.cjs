const { join } = require('node:path');
const { app, BrowserWindow, webContents } = require('electron');
const conf = JSON.parse(process.env.CLO1034_CONFIG);
const {
    BrowserViews,
    DeviceBrowsers,
    DeviceBrowserAgent,
    RemoteBrowserControllers,
    openDeviceBrowserProfile,
    openCloudBrowserProxy,
    CloudBrowserControlClient,
} = require(join(conf.temp, 'fixture.cjs'));

app.setPath('userData', join(conf.temp, 'userData'));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (process.platform === 'darwin') {
    app.dock?.hide();
    app.setActivationPolicy?.('accessory');
}

app.whenReady().then(async () => {
    const win = new BrowserWindow({
        width: 800, height: 600, show: false, focusable: false, transparent: true, frame: false, skipTaskbar: true,
    });
    win.setIgnoreMouseEvents(true);
    const { daemonId, projectId, place, chatId, url, token, machineId } = conf;
    const connected = new AbortController();
    const browsers = new DeviceBrowsers({
        routes: {
            state: id => id === daemonId ? 'available' : 'unsupported',
            deviceKey: id => id === daemonId ? 'fixture-device' : undefined,
            open: async (id, lifetime) => {
                if (id !== daemonId) throw new Error('Wrong device');
                const proxy = await openCloudBrowserProxy({ url, token, machineId }, lifetime);
                return { deviceKey: 'fixture-device', proxy };
            },
        },
        openProfile: openDeviceBrowserProfile,
        createViews: (window, partition, id, notify) => new BrowserViews(window, partition, notify, { routed: { daemonId: id } }),
        publish: () => undefined,
        routeChanged: () => undefined,
    });
    let controllers;
    const agent = new DeviceBrowserAgent({
        browsers,
        usable: window => !window.isDestroyed(),
        panel: window => controllers.panelOf(window),
    });
    controllers = new RemoteBrowserControllers({
        backends: {
            remoteBrowserControlTargets: () =>
                connected.signal.aborted ? [] : [{ daemonId, deviceKey: 'fixture-device', connected: connected.signal }],
            openRemoteBrowserControl: async (_id, handlers, signal) => {
                const client = await CloudBrowserControlClient.connect(
                    { url, token, machineId, handlers },
                    AbortSignal.any([connected.signal, signal])
                );
                return { client, deviceKey: 'fixture-device', connected: connected.signal };
            },
        },
        agent,
        windows: () => [win],
        usable: window => !window.isDestroyed(),
    });
    controllers.setPanelContext(win.id, { daemonId, projectId, place, chatId });
    if (conf.attachSelected) {
        await win.loadURL('data:text/html,Cloud fixture');
        win.showInactive();
        const target = { daemonId, space: projectId };
        if (await browsers.open(win, target) !== 'native') throw new Error('Fixture route unavailable');
        await browsers.command(win, target, { type: 'bounds', bounds: { x: 0, y: 0, width: 600, height: 400 } });
        await browsers.command(win, target, { type: 'new', url: conf.siteUrl });
        const started = Date.now();
        while (true) {
            const page = webContents.getAllWebContents().find(contents => contents.getURL() === conf.siteUrl && !contents.isLoading());
            if (page && win.isVisible()) {
                await page.executeJavaScript("document.querySelector('h1').textContent = 'Existing Electron tab 936'; 1");
                break;
            }
            if (Date.now() - started > 8500) throw new Error('Selected fixture tab did not load');
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
    controllers.sync();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
        for (const command of chunk.trim().split('\n')) {
            if (command === 'disconnect') connected.abort();
            if (command === 'quit') {
                controllers.dispose();
                browsers.windowClosed(win);
                win.destroy();
                app.exit(0);
            }
        }
    });
}).catch(error => {
    process.stderr.write(String(error) + '\n');
    app.exit(1);
});
