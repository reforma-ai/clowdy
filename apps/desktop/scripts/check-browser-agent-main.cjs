process.on('uncaughtException', error => {
    console.error(error);
    process.exit(1);
});
process.on('unhandledRejection', error => {
    console.error(error);
    process.exit(1);
});
const { app, BaseWindow, BrowserWindow, dialog, nativeImage, screen, session } = require('electron');
dialog.showMessageBoxSync = () => {
    throw new Error('Fixture refused a native message box');
};
dialog.showSaveDialogSync = () => {
    throw new Error('Fixture refused a native save dialog');
};
const http = require('node:http');
const { statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
for (const name of ['CLOWDY_AGENT_BUNDLE', 'CLOWDY_VIEWS_BUNDLE', 'CLOWDY_REACT_FIXTURE']) {
    const file = process.env[name];
    if (!file || !path.isAbsolute(file) || !statSync(file).isFile()) throw new Error(`Invalid fixture path: ${name}`);
}
const { BrowserAgent } = require(process.env.CLOWDY_AGENT_BUNDLE);
const { BrowserViews, installBrowserPermissions } = require(process.env.CLOWDY_VIEWS_BUNDLE);
const assert = (value, message) => {
    if (!value) throw new Error(message);
};
const waitForDebuggerRelease = async contents => {
    const deadline = Date.now() + 3000;
    while (contents.debugger.isAttached() && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 20));
    assert(!contents.debugger.isAttached(), 'cursor cleanup did not release the debugger');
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
        response.end(
            "<title>Other origin</title><body><button onclick=\"parent.postMessage('cross-clicked','*')\">Cross frame button</button><script>window.inputEvents=[];for(const type of ['mousedown','mouseup','mousemove','click','wheel','keydown','keyup','input'])document.addEventListener(type,()=>window.inputEvents.push(type),true);</script></body>"
        );
    });
    await new Promise(resolve => otherServer.listen(0, '::1', resolve));
    const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 600, height: 400, focusable: false });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<html><body></body></html>');
    window.showInactive();
    await new Promise(resolve => setTimeout(resolve, 100));
    const browserSession = session.fromPartition('check-agent');
    installBrowserPermissions(browserSession, () => window);
    const views = new BrowserViews(window, browserSession, () => {});
    views.execute({ type: 'space', space: 'p' });
    const bounds = { x: 0, y: 0, width: 600, height: 368 };
    const agent = new BrowserAgent(() => {});
    const address = `http://127.0.0.1:${server.address().port}/`;
    if (process.env.CLOWDY_AGENT_FIXTURE === 'background') {
        const otherUrl = `http://[::1]:${otherServer.address().port}/`;
        views.execute({ type: 'space', space: 'background-check' });
        views.execute({ type: 'new' });
        const foregroundTab = views.state().selectedId;
        const opened = await agent.execute(request('l', { type: 'open', url: address, newTab: true }), views, false);
        const tabId = opened.tabId;
        const tab = views.agentTab('p', tabId, false, false, true);
        const previousProcess = tab.contents.getOSProcessId();
        const viewport = views.agentViewport(tabId);
        assert(
            opened.url === address &&
                viewport.width === 1280 &&
                viewport.height === 800 &&
                views.state().selectedId === foregroundTab,
            'opening in a hidden space did not use the default viewport or changed the foreground tab'
        );
        const moved = await agent.execute(request('l', { type: 'navigate', url: otherUrl }), views);
        assert(moved.url === otherUrl && moved.title === 'Other origin', 'cross-origin navigation failed');
        assert(tab.contents.getOSProcessId() !== previousProcess, 'navigation did not cross renderer processes');
        const observed = await agent.execute(request('l', { type: 'observe', full: true }), views);
        const button = observed.text.match(/(\d+) button "Cross frame button"/);
        assert(button, 'the background page did not expose its current button');
        await agent.execute(request('l', { type: 'click', target: { ref: Number(button[1]) } }), views);
        const capture = await agent.execute(request('l', { type: 'screenshot' }), views);
        assert(
            (await tab.contents.executeJavaScript('window.inputEvents.filter(type => type === "click").length')) ===
                1 &&
                !nativeImage.createFromBuffer(Buffer.from(capture.image.data, 'base64')).isEmpty() &&
                views.state().selectedId === foregroundTab &&
                !views.agentVisible(tabId, 'p'),
            'background interaction did not reach the hidden page without changing the foreground tab'
        );
        agent.end('l');
        await waitForDebuggerRelease(tab.contents);
        assert(BaseWindow.getAllWindows().length === 1, 'the background window survived the lease ending');
        await agent.execute(request('resumed', { type: 'open', url: otherUrl, resume: true }), views, false);
        assert(views.state().selectedId === foregroundTab, 'resuming a background lease changed the foreground tab');
        views.execute({ type: 'space', space: 'p' });
        views.execute({ type: 'bounds', bounds });
        assert(views.state().selectedId === tabId, 'returning to the space did not restore the controlled tab');
        assert(
            BaseWindow.getAllWindows().length === 1,
            `the background window survived return to the space (window ${window.webContents.mainFrame.visibilityState}, tab visible ${views.agentVisible(tabId, 'p')})`
        );
        views.onAgentCommand(tabId, 'pause');
        const paused = await agent
            .execute(request('resumed', { type: 'observe', full: true }), views)
            .catch(error => error);
        assert(paused instanceof Error, 'the agent still controlled the tab after Stop');
        views.onAgentCommand(tabId, 'resume');
        views.execute({ type: 'bounds', bounds: null });
        await tab.contents.executeJavaScript('window.inputEvents = []');
        await agent.execute(request('resumed', { type: 'click', target: { x: 20, y: 20 } }), views);
        assert(
            !views.agentVisible(tabId, 'p') &&
                (await tab.contents.executeJavaScript('window.inputEvents.includes("click")')),
            'the agent could not click without opening the panel'
        );
        views.execute({ type: 'bounds', bounds });
        window.hide();
        const hiddenCapture = await agent.execute(request('resumed', { type: 'screenshot' }), views);
        assert(hiddenCapture.image && !window.isVisible(), 'capture required the main window to be visible');
        window.showInactive();
        views.execute({ type: 'space', space: 'background-check' });
        await agent.execute(request('resumed', { type: 'click', target: { x: 20, y: 20 } }), views);
        await agent.execute(request('resumed', { type: 'handoff', reason: 'other' }), views);
        agent.end('resumed');
        await waitForDebuggerRelease(tab.contents);
        assert(BaseWindow.getAllWindows().length === 1, 'the background window survived handoff cleanup');
        console.log('PASS background tab across spaces');
        app.exit(0);
        return;
    }
    views.execute({ type: 'bounds', bounds });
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
        first.some(event => event[0] === 'click' && event[1] === 80),
        'user click did not land'
    );
    const before = first.filter(event => event[0] === 'mouseup').length;
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await tab.contents.executeJavaScript('window.events');
    assert(after.filter(event => event[0] === 'mouseup').length === before, 'late mouseup after stop');
    agent.end('l');
    assert(!tab.contents.isDestroyed() && views.state().tabs.some(item => item.id === tabId), 'end closed the page');
    await waitForDebuggerRelease(tab.contents);
    await agent.execute(request('l2', { type: 'open', url: address }), views);
    assert(views.state().selectedId === tabId, 'next run did not reattach');
    views.execute({ type: 'bounds', bounds: null });
    const occludedCapture = await agent.execute(request('l2', { type: 'screenshot' }), views);
    assert(
        occludedCapture.image && !views.agentVisible(tabId, 'p'),
        'an occluded browser did not capture in the background'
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
    const attachSelected = request('l3', { type: 'open', url: 'about:blank', attachSelected: true });
    window.isMinimized = () => true;
    const hiddenAttachment = await agent.execute(attachSelected, views).catch(error => error);
    delete window.isMinimized;
    assert(
        hiddenAttachment.message === 'The browser tab is not visible. Ask the user to bring it back.' &&
            !selected.contents.debugger.isAttached(),
        'the agent attached the selected file without a visible panel'
    );
    const attached = await agent.execute(attachSelected, views);
    assert(attached.url === fileUrl && views.state().selectedId === fileTab, 'selected local page was not attached');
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
    agent.endAll();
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
        otherSpaceError === 'No browser page is selected' && views.state().selectedId === fileTab,
        'another space took the selected page'
    );
    views.execute({ type: 'space', space: 'q' });
    views.execute({ type: 'new' });
    const existingHidden = views.state().selectedId;
    views.execute({ type: 'space', space: 'p' });
    const hidden = { ...request('hidden', { type: 'open', url: address }), chatId: 'other', spaceId: 'q' };
    const hiddenOpened = await agent.execute(hidden, views, false);
    assert(
        hiddenOpened.url === address && views.state().selectedId === fileTab,
        'hidden space changed the visible page'
    );
    views.execute({ type: 'space', space: 'q' });
    const hiddenTab = views.state().selectedId;
    assert(
        hiddenTab === hiddenOpened.tabId && hiddenTab !== fileTab && hiddenTab !== existingHidden,
        'agent tab was not selected in its space'
    );
    await agent.execute(hidden, views);
    assert(views.state().selectedId === hiddenTab, 'agent did not resume on the space tab');
    agent.endAll();
    const webAttach = {
        ...hidden,
        leaseId: 'web-attach',
        chatId: 'web-user',
        action: { type: 'open', url: 'about:blank', attachSelected: true },
    };
    let foreignWebError = '';
    try {
        await agent.execute(webAttach, views);
    } catch (error) {
        foreignWebError = error instanceof Error ? error.message : '';
    }
    assert(
        foreignWebError === 'This browser tab belongs to another chat' && views.state().selectedId === hiddenTab,
        'another chat attached an owned web page'
    );
    views.execute({ type: 'new', url: address });
    const userWebTab = views.state().selectedId;
    const userWeb = views.agentTab('q', userWebTab);
    if (userWeb.contents.getURL() !== address)
        await new Promise(resolve => userWeb.contents.once('did-finish-load', resolve));
    const attachedWeb = await agent.execute(webAttach, views);
    const attachedWebContext = await agent.execute({ ...webAttach, action: { type: 'context' } }, views);
    assert(
        attachedWeb.url === address &&
            views.state().selectedId === userWebTab &&
            attachedWebContext.top.kind === 'site',
        'selected web page was not attached as a site'
    );
    agent.endAll();
    views.execute({ type: 'space', space: 'p' });
    const sameSpace = { ...request('same-space', { type: 'open', url: address }), chatId: 'third' };
    const sameSpaceOpened = await agent.execute(sameSpace, views, false);
    assert(
        sameSpaceOpened.url === address && views.state().selectedId === fileTab,
        'another chat changed the selected tab'
    );
    await agent.execute(sameSpace, views, true);
    assert(views.state().selectedId === sameSpaceOpened.tabId, 'the chat could not show its own tab');
    agent.endAll();
    await waitForDebuggerRelease(views.agentTab('p', views.state().selectedId).contents);
    // A fresh lease exercises actions through the same public interface as the agent.
    let stageLease = 'stage-five';
    const stage = action => agent.execute({ ...request(stageLease, action), chatId: 'third' }, views);
    await stage({ type: 'open', url: address });
    const page = views.agentTab('p', views.state().selectedId).contents;
    page.setBackgroundThrottling(false);
    await new Promise(resolve => setTimeout(resolve, 1500));
    await page.executeJavaScript(`
        document.body.innerHTML = \`
          <style>body{margin:0;font:14px sans-serif} button,input,select{margin:4px}
            #menu:hover #menuitem{display:block} #menuitem{display:none}
            #coverwrap{position:relative;width:180px;height:35px} #coverwrap button{position:absolute;left:0;top:0}
            #cover{z-index:2} #far{position:absolute;left:-10000px}</style>
          <label><input type="checkbox" aria-label="Terms">Terms</label>
          <button role="switch" aria-label="Power" aria-checked="false" onclick="this.setAttribute('aria-checked',this.getAttribute('aria-checked')==='true'?'false':'true')">Power</button>
          <select aria-label="Country"><option value="a">First</option><option value="b">Second</option></select>
          <input aria-label="Typing"><button disabled>Disabled action</button><span aria-disabled="true"><button>Inherited disabled action</button></span><button id="hide">Hidden action</button>
          <div id="menu"><button>Hover menu</button><button id="menuitem">Hover item</button></div>
          <div id="coverwrap"><button>Covered action</button><button id="cover">Cookie banner</button></div>
          <input id="slider" aria-label="Slider" type="range" min="0" max="100" value="0" style="width:180px">
          <div id="sortable"><button id="item1">Item one</button><button id="item2">Item two</button></div>
          <div id="native" draggable="true" role="button" aria-label="Native source" style="display:inline-block;width:80px;height:30px">Native source</div>
          <div id="drop" role="button" aria-label="Native target" style="display:inline-block;width:80px;height:30px">Native target</div>
          <canvas id="canvas" width="120" height="50" style="background:#ddd"></canvas>
          <div id="scroller" role="region" aria-label="Scroll area" style="overflow:auto;height:40px;width:150px"><div style="height:400px">Scrollable content</div></div>
          <div id="shadow"></div><div id="react"></div>
          <iframe title="Same frame" srcdoc="<button onclick=&quot;this.textContent='Same clicked'&quot;>Same frame button</button>"></iframe>
          <iframe title="Cross frame" src="${otherUrl}"></iframe>
          <button id="far">Offscreen action</button>
        \`;
        window.addEventListener('message', event => { if (event.data === 'cross-clicked') window.crossClicks = (window.crossClicks || 0) + 1; });
        const shadow = document.querySelector('#shadow').attachShadow({mode:'open'});
        const shadowButton = document.createElement('button');
        shadowButton.textContent = 'Shadow button';
        shadowButton.onclick = () => { shadowButton.textContent = 'Shadow clicked'; };
        shadow.append(shadowButton);
        document.querySelector('#canvas').onpointermove = e => { if (e.buttons) window.canvasMoves=(window.canvasMoves || 0)+1; };
        document.querySelector('#native').ondragstart = e => e.dataTransfer.setData('text/plain','native-ok');
        document.querySelector('#drop').ondragover = e => e.preventDefault();
        document.querySelector('#drop').ondrop = e => { e.preventDefault(); window.nativeDrop=e.dataTransfer.getData('text/plain'); };
        document.querySelector('#item1').onpointerdown = () => { window.sorting=true; };
        document.querySelector('#item2').onpointerup = () => { if(window.sorting) document.querySelector('#sortable').prepend(document.querySelector('#item2')); window.sorting=false; };
        void 0;
    `);
    if (process.env.CLOWDY_REACT_FIXTURE) {
        const { readFileSync } = require('node:fs');
        await page.executeJavaScript(`${readFileSync(process.env.CLOWDY_REACT_FIXTURE, 'utf8')}\n;void 0`);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    const observe = () => stage({ type: 'observe', mode: 'full', full: true });
    let observed = await observe();
    const ref = name => {
        const line = observed.text.split('\n').find(item => item.includes(`"${name}"`));
        if (!line) throw new Error(`Missing fixture ref: ${name}\n${observed.text}`);
        return Number(line.trim().match(/^\d+/)?.[0]);
    };
    const clickRef = name => stage({ type: 'click', target: { ref: ref(name) } });
    const errorIs = async (action, expected) => {
        const message = await stage(action).then(
            () => '',
            error => error.message
        );
        assert(message === expected, `Expected ${expected}; got ${message}`);
    };
    await clickRef('Terms');
    await clickRef('Power');
    await stage({ type: 'select', ref: ref('Country'), option: 'Second' });
    await stage({ type: 'type', ref: ref('Typing'), text: 'typed' });
    await stage({ type: 'key', ref: ref('Typing'), key: 'Backspace' });
    await stage({ type: 'setValue', ref: ref('Typing'), value: 'replaced' });
    const formState = await page.executeJavaScript(
        `({ terms: document.querySelector('[aria-label=Terms]').checked, power: document.querySelector('[role=switch]').getAttribute('aria-checked'), country: document.querySelector('select').value, text: document.querySelector('[aria-label=Typing]').value })`
    );
    assert(
        JSON.stringify(formState) === JSON.stringify({ terms: true, power: 'true', country: 'b', text: 'replaced' }),
        `form state: ${JSON.stringify(formState)}`
    );
    await clickRef('Shadow button');
    await clickRef('Same frame button');
    const frameState = await page.executeJavaScript(
        `({ shadow: document.querySelector('#shadow').shadowRoot.querySelector('button').textContent, same: document.querySelector('iframe').contentDocument.querySelector('button').textContent })`
    );
    assert(
        JSON.stringify(frameState) === JSON.stringify({ shadow: 'Shadow clicked', same: 'Same clicked' }),
        `frame and shadow click result: ${JSON.stringify(frameState)}`
    );
    const initialPointer = screen.getCursorScreenPoint();
    await stage({ type: 'hover', target: { ref: ref('Hover menu') } });
    assert(
        JSON.stringify(screen.getCursorScreenPoint()) === JSON.stringify(initialPointer),
        'browser hover moved the system pointer'
    );
    assert(
        await page.executeJavaScript(`getComputedStyle(document.querySelector('#menuitem')).display !== 'none'`),
        'hover menu did not open'
    );
    await page.executeJavaScript(`new Promise(resolve => {
        const target = document.querySelector('#menu > button');
        target.scrollIntoView({block:'center'});
        const r = target.getBoundingClientRect();
        const frame = document.createElement('iframe');
        frame.id = 'frame-cover';
        window.frameCoverClicks = 0;
        window.addEventListener('message', event => { if (event.data === 'frame-cover-click') window.frameCoverClicks++; });
        frame.style.cssText = 'position:fixed;z-index:99999;border:0;left:'+r.left+'px;top:'+r.top+'px;width:'+r.width+'px;height:'+r.height+'px';
        frame.srcdoc = '<button style="width:100%;height:100%" onclick="parent.postMessage(&quot;frame-cover-click&quot;,&quot;*&quot;)">Frame cover</button>';
        frame.onload = resolve;
        document.body.append(frame);
    })`);
    const frameCoverResult = await clickRef('Hover menu').then(
        () => '',
        error => error.message
    );
    assert(
        frameCoverResult === `Ref ${ref('Hover menu')} is covered by button. Close or scroll it away first.`,
        `frame cover was not reported: ${frameCoverResult}`
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    assert((await page.executeJavaScript('window.frameCoverClicks')) === 0, 'blocked click reached the frame cover');
    await page.executeJavaScript(`document.querySelector('#frame-cover').remove()`);
    await errorIs(
        { type: 'click', target: { ref: ref('Disabled action') } },
        `Ref ${ref('Disabled action')} is disabled.`
    );
    await errorIs(
        { type: 'click', target: { ref: ref('Inherited disabled action') } },
        `Ref ${ref('Inherited disabled action')} is disabled.`
    );
    await errorIs({ type: 'click', target: { ref: 999999 } }, 'Ref 999999 does not exist. Read the page again.');
    const hiddenRef = ref('Hidden action');
    await page.executeJavaScript(`document.querySelector('#hide').style.display='none'`);
    await errorIs({ type: 'click', target: { ref: hiddenRef } }, `Ref ${hiddenRef} is not visible.`);
    const covered = ref('Covered action');
    const blocker = ref('Cookie banner');
    await errorIs(
        { type: 'click', target: { ref: covered } },
        `Ref ${covered} is covered by ${blocker} button "Cookie banner". Close or scroll it away first.`
    );
    await errorIs(
        { type: 'click', target: { ref: ref('Offscreen action') } },
        `Ref ${ref('Offscreen action')} is outside the visible area and could not be scrolled into view.`
    );
    if (process.env.CLOWDY_REACT_FIXTURE) {
        await stage({ type: 'setValue', ref: ref('React input'), value: 'controlled' });
        assert(
            await page.executeJavaScript(
                `document.querySelector('#react input').value==='controlled' && document.querySelector('#react output').textContent==='controlled'`
            ),
            'React controlled input did not update'
        );
    }
    // Check an old ref against a different document in a separate tab so later
    // drag cases still have their fixture, even if navigation changes processes.
    const originalTab = views.state().selectedId;
    const staleAction = action => agent.execute({ ...request('stale-check', action), chatId: 'stale-check' }, views);
    await staleAction({ type: 'open', url: address });
    const stalePage = views.agentTab('p', views.state().selectedId).contents;
    stalePage.setBackgroundThrottling(false);
    await new Promise(resolve => setTimeout(resolve, 1500));
    await stalePage.executeJavaScript(`document.body.innerHTML='<button>Old target</button>'; void 0`);
    const oldObservation = await staleAction({ type: 'observe', mode: 'full', full: true });
    const oldLine = oldObservation.text.split('\n').find(line => line.includes('button "Old target"'));
    assert(oldLine, 'old target was not observed');
    const oldRef = Number(oldLine.trim().match(/^\d+/)?.[0]);
    const afterNavigation = await staleAction({ type: 'navigate', url: otherUrl });
    assert(
        afterNavigation.url === otherUrl && afterNavigation.generation > oldObservation.generation,
        'navigation did not advance generation'
    );
    const staleError = await staleAction({ type: 'click', target: { ref: oldRef } }).then(
        () => '',
        error => error.message
    );
    assert(
        staleError === `Ref ${oldRef} is stale: the page changed. Read the page again.`,
        `unexpected stale ref result: ${staleError}`
    );
    assert(
        (await stalePage.executeJavaScript("window.inputEvents.filter(event => event !== 'mousemove')")).length === 0,
        'stale ref dispatched input to the new document'
    );
    console.log('PASS stale ref after navigation');
    agent.end('stale-check');
    views.selectAgentTab(originalTab, 'p');
    await clickRef('Cross frame button');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert((await page.executeJavaScript('window.crossClicks')) === 1, 'cross-origin frame click failed');
    // Reattachment invalidates child debugger sessions; a previously issued frame ref must
    // either be rejected as stale or reach the same live frame, never a different target.
    const frameRef = ref('Cross frame button');
    await stage({ type: 'handoff', reason: 'other' });
    views.onAgentCommand(views.state().selectedId, 'done');
    agent.end(stageLease);
    await waitForDebuggerRelease(page);
    stageLease = 'stage-five-reattached';
    await stage({ type: 'open', url: address });
    const frameResult = await stage({ type: 'click', target: { ref: frameRef } }).then(
        () => '',
        error => error.message
    );
    assert(
        frameResult === '' || frameResult === `Ref ${frameRef} is stale: the page changed. Read the page again.`,
        'old frame ref failed with an unexpected error'
    );
    if (!frameResult)
        assert((await page.executeJavaScript('window.crossClicks')) === 2, 'old frame ref targeted a different page');
    observed = await observe();
    const point = async selector =>
        page.executeJavaScript(`new Promise(resolve => {
        const element = document.querySelector(${JSON.stringify(selector)});
        element.scrollIntoView({block: 'center', inline: 'center'});
        requestAnimationFrame(() => { const r = element.getBoundingClientRect(); resolve({x:r.x+r.width/2,y:r.y+r.height/2}); });
    })`);
    await stage({ type: 'scroll', target: { ref: ref('Scroll area') }, direction: 'down', pages: 0.5 });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert(
        await page.executeJavaScript(`document.querySelector('#scroller').scrollTop > 0`),
        'ref scroll did not scroll the region'
    );
    const canvas = await point('#canvas');
    await page.executeJavaScript(`
        window.interruptEvents = [];
        for (const type of ['pointerdown', 'pointermove', 'pointerup'])
            document.addEventListener(type, event => window.interruptEvents.push([type, event.clientX, event.buttons]), true);
    `);
    let interruptTimer;
    let injectingUser = false;
    let sawZeroDelta = false;
    let scheduled = false;
    const intercept = (_event, input) => {
        if (injectingUser && input.type === 'mouseMove') sawZeroDelta = input.movementX === 0 && input.movementY === 0;
        if (!scheduled && input.type === 'mouseDown') {
            scheduled = true;
            interruptTimer = setTimeout(() => {
                injectingUser = true;
                try {
                    page.sendInputEvent({
                        type: 'mouseMove',
                        x: 500,
                        y: Math.round(canvas.y),
                        modifiers: ['leftbuttondown'],
                    });
                } finally {
                    injectingUser = false;
                }
            }, 30);
        }
    };
    page.on('before-mouse-event', intercept);
    let interruptError;
    try {
        interruptError = await stage({
            type: 'drag',
            from: { x: canvas.x - 40, y: canvas.y },
            to: { x: canvas.x + 40, y: canvas.y },
            steps: 24,
        }).then(
            () => '',
            error => error.message
        );
    } finally {
        clearTimeout(interruptTimer);
        page.off('before-mouse-event', intercept);
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    const interruptEvents = await page.executeJavaScript('window.interruptEvents');
    const userMove = interruptEvents.findIndex(event => event[0] === 'pointermove' && event[1] === 500);
    assert(
        sawZeroDelta &&
            interruptError === 'The user interacted with this tab. Read the current page before continuing.',
        'zero-delta user movement did not interrupt drag'
    );
    assert(
        userMove >= 0 && interruptEvents.some(event => event[0] === 'pointerup' && event[2] === 0),
        `interrupted drag did not release in the page: ${JSON.stringify(interruptEvents)}`
    );
    assert(
        !interruptEvents.slice(userMove + 1).some(event => event[0] === 'pointermove' && event[2] !== 0),
        `drag continued after user input: ${JSON.stringify(interruptEvents)}`
    );
    await page.executeJavaScript('window.canvasMoves = 0; void 0');
    await stage({
        type: 'drag',
        from: { x: canvas.x - 40, y: canvas.y },
        to: { x: canvas.x + 40, y: canvas.y },
        steps: 12,
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert(await page.executeJavaScript('window.canvasMoves > 0'), 'canvas drag did not deliver pointer moves');
    const slider = await point('#slider');
    await stage({
        type: 'drag',
        from: { x: slider.x - 75, y: slider.y },
        to: { x: slider.x + 75, y: slider.y },
        steps: 12,
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert(
        await page.executeJavaScript(`Number(document.querySelector('#slider').value)>70`),
        'slider drag did not move'
    );
    await stage({ type: 'drag', from: await point('#item1'), to: await point('#item2'), steps: 12 });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert(
        await page.executeJavaScript(`document.querySelector('#sortable').firstElementChild.id==='item2'`),
        'sortable drag did not reorder'
    );
    await stage({ type: 'drag', from: { ref: ref('Native source') }, to: { ref: ref('Native target') }, steps: 12 });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert((await page.executeJavaScript('window.nativeDrop')) === 'native-ok', 'native drag did not drop its data');
    await page.executeJavaScript(
        `window.nativeDrop = ''; document.querySelector('#native').ondragstart = event => event.preventDefault(); void 0`
    );
    await errorIs(
        { type: 'drag', from: { ref: ref('Native source') }, to: { ref: ref('Native target') }, steps: 12 },
        'Native drag and drop is not available for this element.'
    );
    assert((await page.executeJavaScript('window.nativeDrop')) === '', 'cancelled native drag delivered a drop');
    await page.executeJavaScript("document.body.style.minHeight = '2200px'; void 0");
    const fullPage = await stage({ type: 'screenshot', fullPage: true });
    const imageSize = nativeImage.createFromBuffer(Buffer.from(fullPage.image.data, 'base64')).getSize();
    assert(fullPage.image.mimeType === 'image/jpeg' && imageSize.height >= 2200, 'full-page capture was clipped');
    console.log('PASS bounded full-page capture');
    const old = ref('Terms');
    const previousGeneration = observed.generation;
    const navigated = await stage({ type: 'navigate', url: otherUrl });
    assert(
        navigated.url === otherUrl && navigated.generation > previousGeneration,
        'navigation result did not advance'
    );
    await errorIs(
        { type: 'click', target: { ref: old } },
        `Ref ${old} is stale: the page changed. Read the page again.`
    );
    assert((await page.executeJavaScript('document.title')) === 'Other origin', 'stale action affected the new page');
    await stage({ type: 'handoff', reason: 'other' });
    views.onAgentCommand(views.state().selectedId, 'done');
    agent.end(stageLease);
    await waitForDebuggerRelease(page);
    stageLease = 'handoff-navigation';
    const returned = await stage({ type: 'open', url: address });
    assert(returned.url === address, 'completed handoff ignored the requested address');
    console.log('PASS navigation after completed handoff');
    agent.end(stageLease);
    const events = action => agent.execute({ ...request('events', action), chatId: 'events' }, views);
    await events({ type: 'open', url: address });
    const eventPage = views.agentTab('p', views.state().selectedId).contents;
    eventPage.setBackgroundThrottling(false);
    await new Promise(resolve => setTimeout(resolve, 1500));
    await eventPage.debugger.sendCommand('Page.enable');
    let dialogWatchdog;
    eventPage.debugger.on('message', (_event, method, params) => {
        if (method === 'Page.javascriptDialogOpening' && params.type !== 'beforeunload') {
            dialogWatchdog = setTimeout(() => {
                void eventPage.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false }).finally(() => {
                    console.error('Fixture timed out waiting for a dialog answer');
                    process.exit(1);
                });
            }, 1500);
        } else if (method === 'Page.javascriptDialogClosed') clearTimeout(dialogWatchdog);
    });
    await eventPage.executeJavaScript(`
        document.body.innerHTML = '<button id="dialog" style="width:200px;height:80px">Dialog</button>';
        window.preflight = 0;
        document.querySelector('#dialog').onclick = () => { window.preflight++; };
        window.scrollTo(0, 0);
        void 0;
    `);
    const dialogPoint = await eventPage.executeJavaScript(
        `(() => { const r = document.querySelector('#dialog').getBoundingClientRect(); return {x: r.x+r.width/2, y: r.y+r.height/2}; })()`
    );
    await events({ type: 'click', target: dialogPoint });
    assert(
        (await eventPage.executeJavaScript('window.preflight')) === 1,
        `dialog fixture button did not receive input at ${JSON.stringify(dialogPoint)}`
    );
    await eventPage.executeJavaScript(
        `document.querySelector('#dialog').onclick = () => { window.confirmResult = confirm('Continue?'); window.confirmSecond = confirm('Again?'); window.open('https://example.test/'); }; void 0`
    );
    const dialogResult = await events({ type: 'click', target: dialogPoint });
    await new Promise(resolve => setTimeout(resolve, 200));
    const dialogNotices = await events({ type: 'logs' });
    assert(
        [...(dialogResult.notices ?? []), ...(dialogNotices.notices ?? [])].some(
            item => item.includes('confirm') && item.includes('Continue?')
        ),
        `confirm notice missing: ${JSON.stringify([dialogResult, dialogNotices])}`
    );
    await events({ type: 'dialog', action: 'dismiss' });
    await new Promise(resolve => setTimeout(resolve, 100));
    const second = await events({ type: 'logs' });
    assert(
        second.notices?.some(item => item.includes('Again?')),
        'second confirm notice missing'
    );
    await events({ type: 'dialog', action: 'accept' });
    await new Promise(resolve => setTimeout(resolve, 250));
    const popupResult = await events({ type: 'logs' });
    assert(
        popupResult.notices?.some(item => item.includes('Popup denied')),
        'popup notice missing'
    );
    assert(
        await eventPage.executeJavaScript('window.confirmResult === false && window.confirmSecond === true'),
        'confirm answers were not applied'
    );
    await eventPage.executeJavaScript(
        `console.error('fixture error'); setTimeout(() => { throw new Error('fixture exception'); }, 0); fetch('http://127.0.0.1:1/fail').catch(() => {}); void 0`
    );
    await new Promise(resolve => setTimeout(resolve, 400));
    const waitingErrors = await events({ type: 'logs', levels: ['info'] });
    assert(
        waitingErrors.notices?.some(item => item.includes('errors are waiting')),
        'error notice missing'
    );
    const errors = await events({ type: 'logs' });
    assert(
        errors.text.includes('fixture error') &&
            errors.text.includes('fixture exception') &&
            errors.text.includes('[network]'),
        'logs missed page errors'
    );
    await eventPage.executeJavaScript(
        `document.querySelector('#dialog').onclick = () => prompt('Not supported'); void 0`
    );
    await events({ type: 'click', target: dialogPoint });
    await new Promise(resolve => setTimeout(resolve, 200));
    const prompt = await events({ type: 'logs' });
    assert(
        prompt.notices?.some(item => item.includes('Prompt dialogs are not supported')) ||
            prompt.text.includes('prompt() is not supported'),
        'unsupported prompt was not reported'
    );
    await eventPage.executeJavaScript(
        `const a = document.createElement('a'); a.href='data:text/plain,fixture'; a.download='fixture.txt'; a.click(); void 0`
    );
    await new Promise(resolve => setTimeout(resolve, 300));
    const download = await events({ type: 'logs' });
    assert(
        download.notices?.some(item => item.includes('Download cancelled')),
        'download notice missing'
    );
    await eventPage.executeJavaScript(
        `window.onbeforeunload = e => { e.preventDefault(); e.returnValue = ''; }; void 0`
    );
    await events({ type: 'click', target: { x: 250, y: 150 } });
    await eventPage.loadURL(otherUrl).catch(() => {});
    assert(eventPage.getURL() === address, 'unrequested navigation bypassed beforeunload');
    await eventPage.executeJavaScript('void 0');
    await new Promise(resolve => setTimeout(resolve, 100));
    const unload = await events({ type: 'navigate', url: otherUrl });
    assert(
        unload.url === otherUrl && unload.notices?.some(item => item.includes('prevent navigation')),
        'beforeunload did not permit controlled navigation'
    );
    console.log('PASS dialog, popup, logs, download and unload');
    console.log('PASS Stage 5 element actions');
    agent.endAll();
    assert(!window.isFocused(), 'fixture window became focused');
    console.log('PASS inactive window and unchanged pointer');
    window.destroy();
    server.close();
    otherServer.close();
    console.log('PASS user click, stop, soft end and reattachment');
    app.quit();
});
