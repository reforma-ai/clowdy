const assert = require('node:assert/strict');
const { app, BrowserWindow, session, dialog } = require('electron');
const { BrowserAgent } = require('./agent.cjs');
const { BrowserViews, installBrowserPermissions } = require('./views.cjs');
const { serve, ref } = require('./page.cjs');
dialog.showMessageBoxSync = () => { throw new Error('Fixture refused a native dialog'); };
process.on('unhandledRejection', error => { console.error(error); process.exit(1); });
app.whenReady().then(async () => {
    app.setActivationPolicy('accessory');
    const { server, url } = await serve();
    const window = new BrowserWindow({ show: false, focusable: false, webPreferences: { sandbox: true } });
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<body>Fixture shell</body>');
    const partition = session.fromPartition('clo1020-fixture');
    installBrowserPermissions(partition, () => window);
    const views = new BrowserViews(window, partition, () => {});
    views.execute({ type: 'space', space: 'p' });
    const agent = new BrowserAgent(() => {});
    let sequence = 0;
    const execute = action => agent.execute({
        type: 'action', actionId: `a${++sequence}`, leaseId: 'l', runId: 'r', chatId: 'c', spaceId: 'p', action,
    }, views, false);
    try {
        const opened = await execute({ type: 'open', url, newTab: true });
        const tab = views.agentTab('p', opened.tabId, false, false, true);
        tab.contents.setBackgroundThrottling(false);
        assert.equal(opened.url, url);
        // The real BrowserViews tab is hidden; the normal agent entry must still work.
        let observed = await execute({ type: 'observe', full: true });
        assert.match(observed.text, /Frame action/);
        assert.doesNotMatch(observed.text, /not-for-output/);
        const input = ref(observed.text, 'textbox', 'Name');
        const save = ref(observed.text, 'button', 'Save');
        await execute({ type: 'click', target: { ref: input } });
        await execute({ type: 'type', ref: input, text: 'Electron 🦊é' });
        await execute({ type: 'key', ref: null, key: 'Backspace' });
        await execute({ type: 'click', target: { ref: save } });
        observed = await execute({ type: 'observe', full: true });
        assert.match(observed.text, /Saved Electron 🦊/);
        const picture = await execute({ type: 'screenshot' });
        assert.equal(picture.image.mimeType, 'image/png');
        assert.ok(Buffer.from(picture.image.data, 'base64').length > 100);
        assert.equal(views.agentTab('p', opened.tabId, false, false, true).contents, tab.contents);
        // Hold a real CDP reply, then use the existing Desktop takeover control.
        const send = tab.contents.debugger.sendCommand.bind(tab.contents.debugger);
        let release;
        let started;
        const reached = new Promise(resolve => { started = resolve; });
        tab.contents.debugger.sendCommand = async (method, ...params) => {
            const result = await send(method, ...params);
            if (method === 'Page.getLayoutMetrics') {
                started();
                await new Promise(resolve => { release = resolve; });
            }
            return result;
        };
        const pending = execute({ type: 'observe' });
        const refused = assert.rejects(pending, /paused|stopped|control/i);
        await reached;
        views.onAgentCommand(opened.tabId, 'pause');
        release();
        await refused;
        await assert.rejects(execute({ type: 'type', ref: null, text: 'forbidden' }), /paused|stopped|control/i);
        assert.equal(await tab.contents.executeJavaScript('document.querySelector("input").value'), 'Electron 🦊');
        tab.contents.debugger.sendCommand = send;
        console.log(JSON.stringify({ host: 'Electron', version: process.versions.electron,
            passed: ['normal BrowserAgent entry', 'hidden BrowserViews tab', 'observe child frame', 'password redaction',
                'click', 'type', 'screenshot', 'same tab', 'takeover rejects held result and input'] }));
    } finally {
        agent.endAll();
        await new Promise(resolve => setTimeout(resolve, 300));
        window.destroy();
        server.close();
        app.quit();
    }
}).catch(error => { console.error(error); app.exit(1); });
