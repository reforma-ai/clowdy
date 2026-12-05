const { app, BrowserWindow, session } = require('electron');
const http = require('node:http');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
process.on('uncaughtException', error => {
    console.error(error);
    process.exit(1);
});
process.on('unhandledRejection', error => {
    console.error(error);
    process.exit(1);
});
const { BrowserAgent } = require(process.env.CLOWDY_AGENT_BUNDLE);
const { BrowserViews } = require(process.env.CLOWDY_VIEWS_BUNDLE);
const assert = (value, message) => {
    if (!value) throw new Error(message);
};
const request = (leaseId, action) => ({
    type: 'action',
    actionId: 'a',
    leaseId,
    runId: 'r',
    chatId: 'c',
    spaceId: 'p',
    action,
});
app.whenReady().then(async () => {
    app.setActivationPolicy('accessory');
    const server = http.createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(
            '<html><body style="height:100vh;margin:0;background:white"><script>window.events=[];for(const name of ["mousedown","mouseup","click"])document.addEventListener(name,e=>events.push([name,e.clientX]));</script></body></html>'
        );
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const otherServer = http.createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<title>Other origin</title><body>Other origin</body>');
    });
    await new Promise(resolve => otherServer.listen(0, '::1', resolve));
    const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 600, height: 400, focusable: false });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<html><body></body></html>');
    window.showInactive();
    await new Promise(resolve => setTimeout(resolve, 100));
    const views = new BrowserViews(window, session.fromPartition('check-agent'), () => {});
    views.execute({ type: 'space', space: 'p' });
    views.execute({ type: 'bounds', bounds: { x: 0, y: 0, width: 600, height: 368 } });
    const agent = new BrowserAgent(() => {});
    const address = `http://127.0.0.1:${server.address().port}/`;
    await agent.execute(request('l', { type: 'open', url: address }), views);
    await new Promise(resolve => setTimeout(resolve, 300));
    const tabId = views.state().selectedId;
    const tab = views.agentTab('p', tabId);
    tab.contents.setBackgroundThrottling(false);
    // Chromium may need more time to make an off-screen HTTP view interactive.
    await new Promise(resolve => setTimeout(resolve, 1500));
    await tab.contents.executeJavaScript(`
        const form = document.createElement('form');
        form.style.cssText = 'position:absolute;left:300px;top:200px';
        form.innerHTML = '<input><button type="submit">Submit</button>';
        window.submitted = 0;
        form.addEventListener('submit', event => { event.preventDefault(); window.submitted++; });
        document.body.append(form);
        form.querySelector('input').focus();
    `);
    await agent.execute(request('l', { type: 'key', ref: null, key: 'Enter' }), views);
    assert((await tab.contents.executeJavaScript('window.submitted')) === 1, 'Enter did not submit the form');
    await tab.contents.executeJavaScript(`
        window.multi = [];
        for (const name of ['click', 'dblclick']) document.addEventListener(name, event => window.multi.push([name, event.detail]));
    `);
    await agent.execute(request('l', { type: 'click', target: { x: 90, y: 90 }, count: 2 }), views);
    await new Promise(resolve => setTimeout(resolve, 100));
    const multi = await tab.contents.executeJavaScript('window.multi');
    assert(
        JSON.stringify(multi) ===
            JSON.stringify([
                ['click', 1],
                ['click', 2],
                ['dblclick', 2],
            ]),
        'double click did not deliver both clicks'
    );
    const click = agent.execute(request('l', { type: 'click', target: { x: 20, y: 20 } }), views);
    tab.contents.sendInputEvent({ type: 'mouseDown', x: 80, y: 40, button: 'left', clickCount: 1 });
    tab.contents.sendInputEvent({ type: 'mouseUp', x: 80, y: 40, button: 'left', clickCount: 1 });
    views.onAgentCommand(tabId, 'pause');
    await click.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 100));
    const first = await tab.contents.executeJavaScript('window.events');
    assert(
        first.some(event => event[0] === 'click' && event[1] === 20),
        'agent click did not land'
    );
    assert(
        first.some(event => event[0] === 'click' && event[1] === 80),
        'user click did not land'
    );
    const before = first.filter(event => event[0] === 'mouseup').length;
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await tab.contents.executeJavaScript('window.events');
    assert(after.filter(event => event[0] === 'mouseup').length === before, 'late mouseup after stop');
    agent.end('l');
    assert(!tab.contents.isDestroyed() && views.state().tabs.some(item => item.id === tabId), 'end closed the page');
    await agent.execute(request('l2', { type: 'open', url: address }), views);
    assert(views.state().selectedId === tabId, 'next run did not reattach');
    views.execute({ type: 'bounds', bounds: null });
    let occludedError = '';
    try {
        await agent.execute(request('l2', { type: 'screenshot' }), views);
    } catch (error) {
        occludedError = error instanceof Error ? error.message : '';
    }
    assert(
        occludedError === 'The browser tab is not visible. Ask the user to bring it back.',
        'an occluded browser did not refuse capture as hidden'
    );
    views.execute({ type: 'bounds', bounds: { x: 0, y: 0, width: 600, height: 368 } });
    const previousProcess = tab.contents.getOSProcessId();
    const otherUrl = `http://[::1]:${otherServer.address().port}/`;
    const moved = await agent.execute(request('l2', { type: 'navigate', url: otherUrl }), views);
    assert(moved.url === otherUrl && moved.title === 'Other origin', 'cross-origin navigation failed');
    assert(tab.contents.getOSProcessId() !== previousProcess, 'navigation did not cross renderer processes');
    agent.endAll();
    const file = path.join(app.getPath('userData'), 'fixture.html');
    writeFileSync(file, '<html><body>Selected local page</body></html>');
    const fileUrl = pathToFileURL(file).href;
    views.execute({ type: 'new', url: fileUrl });
    const fileTab = views.state().selectedId;
    const selected = views.agentTab('p', fileTab);
    if (selected.contents.getURL() !== fileUrl)
        await new Promise(resolve => selected.contents.once('did-finish-load', resolve));
    const attached = await agent.execute(
        request('l3', { type: 'open', url: 'about:blank', attachSelected: true }),
        views
    );
    assert(attached.url === fileUrl && views.state().selectedId === fileTab, 'selected local page was not attached');
    agent.endAll();
    let otherChatError = '';
    try {
        await agent.execute(
            { ...request('l4', { type: 'open', url: 'about:blank', attachSelected: true }), chatId: 'other' },
            views
        );
    } catch (error) {
        otherChatError = error instanceof Error ? error.message : '';
    }
    assert(
        otherChatError === 'This browser tab belongs to another chat' && views.state().selectedId === fileTab,
        'another chat took the selected page'
    );
    let otherSpaceError = '';
    try {
        await agent.execute(
            {
                ...request('l5', { type: 'open', url: 'about:blank', attachSelected: true }),
                chatId: 'wrong-space',
                spaceId: 'q',
            },
            views
        );
    } catch (error) {
        otherSpaceError = error instanceof Error ? error.message : '';
    }
    assert(
        otherSpaceError === 'No local page is selected' && views.state().selectedId === fileTab,
        'another space took the selected page'
    );
    views.execute({ type: 'space', space: 'q' });
    views.execute({ type: 'new' });
    const existingHidden = views.state().selectedId;
    views.execute({ type: 'space', space: 'p' });
    const hidden = { ...request('hidden', { type: 'open', url: address }), chatId: 'other', spaceId: 'q' };
    let refusal = '';
    try {
        await agent.execute(hidden, views, false);
    } catch (error) {
        refusal = error instanceof Error ? error.message : '';
    }
    assert(
        refusal === 'The browser tab is not visible. Ask the user to bring it back.' &&
            views.state().selectedId === fileTab,
        'hidden space changed the visible page'
    );
    views.execute({ type: 'space', space: 'q' });
    const hiddenTab = views.state().selectedId;
    assert(
        hiddenTab && hiddenTab !== fileTab && hiddenTab !== existingHidden,
        'agent tab was not selected in its space'
    );
    await agent.execute(hidden, views);
    assert(views.state().selectedId === hiddenTab, 'agent did not resume on the space tab');
    agent.endAll();
    let webPageError = '';
    try {
        await agent.execute(
            {
                ...hidden,
                leaseId: 'web-attach',
                chatId: 'web-user',
                action: { type: 'open', url: 'about:blank', attachSelected: true },
            },
            views
        );
    } catch (error) {
        webPageError = error instanceof Error ? error.message : '';
    }
    assert(
        webPageError === 'No local page is selected' && views.state().selectedId === hiddenTab,
        'a web page was attached as a local file'
    );
    views.execute({ type: 'space', space: 'p' });
    const sameSpace = { ...request('same-space', { type: 'open', url: address }), chatId: 'third' };
    refusal = '';
    try {
        await agent.execute(sameSpace, views, false);
    } catch (error) {
        refusal = error instanceof Error ? error.message : '';
    }
    assert(
        refusal === 'The browser tab is not visible. Ask the user to bring it back.' &&
            views.state().selectedId === fileTab,
        'another chat changed the selected tab'
    );
    await agent.execute(sameSpace, views, true);
    assert(views.state().selectedId !== fileTab, 'the chat could not resume its own tab');
    agent.endAll();
    window.destroy();
    server.close();
    otherServer.close();
    console.log('PASS user click, stop, soft end and reattachment');
    app.quit();
});
