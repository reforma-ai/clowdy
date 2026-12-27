import { afterEach, expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { BrowserRepl } from '../src/browser/repl';
import { browserTools } from '../src/runs/browser-tools';

import type { BrowserAction, BrowserRequest } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';

const owner = { runId: 'run-1', chatId: 'chat-1' };
const brokers: BrowserBroker[] = [];
afterEach(async () => {
    for (const broker of brokers.splice(0)) broker.stop();
    await Promise.resolve();
});
const VIEWPORT_READ = '{"width":393,"height":852,"deviceScaleFactor":3,"mobile":true,"emulated":true}';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
function setup(
    silentActions = false,
    approved = true,
    selectedFile = false,
    includeUiImage = true,
    broker = new BrowserBroker()
) {
    brokers.push(broker);
    const messages: BrowserRequest[] = [];
    let contextLocal = selectedFile;
    let generation = 1;
    let actionError: { type: BrowserAction['type']; message: string } | undefined;
    const tabs = new Map([['tab-1', selectedFile ? 'file:///example.html' : 'https://example.test/']]);
    const markers = new Map<string, string>();
    const leases = new Map<string, string>();
    let lastTab = 'tab-1';
    let selectedTab = lastTab;
    let opened = false;
    let nextTab = 1;
    const connection: BrowserConnection = {
        send(message) {
            messages.push(message);
            if (message.type === 'native-computer' && message.name === 'list_apps_structured') {
                queueMicrotask(() =>
                    broker.nativeReply(connection, message.actionId, '{"content":[{"type":"text","text":"[]"}]}')
                );
                return;
            }
            if (message.type === 'native-computer' && message.name === 'browser_tabs') {
                const args = JSON.parse(message.arguments);
                if (args.marker) {
                    markers.set(args.tabId, args.marker);
                    queueMicrotask(() => broker.nativeReply(connection, message.actionId, ''));
                    return;
                }
                queueMicrotask(() =>
                    broker.nativeReply(
                        connection,
                        message.actionId,
                        JSON.stringify(
                            [...tabs].map(([id, url]) =>
                                url === 'about:blank'
                                    ? { id, ownedBlank: true, ...(markers.has(id) && { marker: markers.get(id) }) }
                                    : url.startsWith('file:')
                                      ? { id }
                                      : { id, url, title: 'Example' }
                            )
                        )
                    )
                );
                return;
            }
            if (message.type === 'native-computer' && message.name === 'browser_close_tab') {
                const { tabId } = JSON.parse(message.arguments);
                tabs.delete(tabId);
                queueMicrotask(() => broker.nativeReply(connection, message.actionId, ''));
                return;
            }
            if (message.type !== 'action') return;
            if (message.action.type === 'open') {
                let id = message.action.attachSelected ? selectedTab : (message.action.tabId ?? lastTab);
                if (message.action.newTab) {
                    id = opened ? `tab-${++nextTab}` : 'tab-1';
                    tabs.set(id, message.action.blank ? 'about:blank' : message.action.url);
                }
                if (message.action.navigateSelected) tabs.set(id, message.action.url);
                leases.set(message.leaseId, id);
                lastTab = id;
                selectedTab = id;
                opened = true;
            }
            if (message.action.type === 'navigate' && message.action.url)
                tabs.set(leases.get(message.leaseId) ?? lastTab, message.action.url);
            if (actionError && message.action.type === actionError.type) {
                const error = actionError.message;
                actionError = undefined;
                queueMicrotask(() => broker.reply(connection, message.leaseId, message.actionId, undefined, error));
                return;
            }
            if (message.action.type === 'context') {
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        generation: '00000000-0000-4000-8000-000000000001',
                        top: contextLocal
                            ? { kind: 'local-file', generation: '00000000-0000-4000-8000-000000000002' }
                            : {
                                  kind: 'site',
                                  origin: 'https://example.test',
                                  generation: '00000000-0000-4000-8000-000000000002',
                              },
                        frames: [],
                        complete: false,
                    })
                );
                return;
            }
            queueMicrotask(() =>
                broker.reply(connection, message.leaseId, message.actionId, {
                    url: tabs.get(leases.get(message.leaseId) ?? lastTab) ?? 'https://example.test/',
                    title: 'Example',
                    generation,
                    tabId: leases.get(message.leaseId) ?? lastTab,
                    ...(message.action.type === 'observe'
                        ? { text: '+ 2 button "Done"' }
                        : message.action.type === 'viewport' &&
                            message.action.width === undefined &&
                            !message.action.reset
                          ? { text: VIEWPORT_READ }
                          : silentActions
                            ? {}
                            : { text: message.action.type }),
                    ...(message.action.type === 'screenshot' ? { image: { mimeType: 'image/png', data: png } } : {}),
                    ...(includeUiImage && { uiImage: { mimeType: 'image/png', data: png } }),
                })
            );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    return {
        broker,
        connection,
        messages,
        repl: new BrowserRepl(broker, owner, async () => approved),
        selectTab: (id: string, url: string) => {
            tabs.set(id, url);
            selectedTab = id;
        },
        setContextLocal: (value: boolean) => {
            contextLocal = value;
        },
        setGeneration: (value: number) => {
            generation = value;
        },
        failAction: (type: BrowserAction['type'], message: string) => {
            actionError = { type, message };
        },
    };
}
const signal = () => new AbortController().signal;
const browserActions = (messages: BrowserRequest[]) =>
    messages.flatMap(m => (m.type === 'action' && m.action.type !== 'context' ? [m.action] : []));

test('computer bindings survive another run in the same chat and stay isolated from another chat', async () => {
    const { broker, repl } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' });
    const other = new BrowserRepl(broker, { runId: 'run-3', chatId: 'chat-2' });
    await repl.execute('let answer = await Promise.resolve(41)', signal(), 'First', true);
    expect((await later.execute('answer + 1', signal(), 'Second', true)).text).toContain('42');
    await expect(other.execute('answer', signal(), 'Other', true)).rejects.toThrow();
});

test('a retained tab uses the current run to open a page', async () => {
    const { broker, repl, messages } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    await repl.execute('let page = await cua.getTab()', signal(), 'First', true);
    await later.execute('await page.goto("https://example.test/")', signal(), 'Second', true);
    const request = messages.find(message => message.type === 'action' && message.action.type === 'open');
    expect(request).toMatchObject({ type: 'action', runId: 'run-2', chatId: 'chat-1' });
});

test('a running agent can resume the same tab on its next browser call after idle release', async () => {
    const { repl, messages } = setup(false, true, false, true, new BrowserBroker(2_000, undefined, 20));
    await repl.execute(
        'let held = await cua.getTab(); await held.goto("https://example.test/")',
        signal(),
        'Open',
        true
    );
    await Bun.sleep(60);
    const ended = messages.find(message => message.type === 'end');
    expect(ended).toBeDefined();

    const result = await repl.execute('[held.id, await held.getAXState()]', signal(), 'Read again', true);
    expect(result.text).toContain('tab-1');
    expect(result.text).toContain('button');
    const resumed = messages.find(
        message => message.type === 'action' && message.action.type === 'open' && message.action.resume
    );
    expect(resumed).toMatchObject({ runId: owner.runId });
    expect(resumed).not.toMatchObject({ leaseId: ended?.leaseId });
});

test('a legacy browser call can attach a different selected tab after idle release', async () => {
    const { repl, messages, selectTab } = setup(true, true, false, true, new BrowserBroker(2_000, undefined, 20));
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await Bun.sleep(60);
    expect(messages.some(message => message.type === 'end')).toBe(true);
    await expect(repl.execute('return await tab.getAXState()', signal())).rejects.toThrow(
        'Open a page or attach the selected page first'
    );

    selectTab('tab-2', 'https://example.test/other');
    const newPage = await repl.execute('return await tab.attachSelected()', signal());
    expect(newPage.text).toContain('https://example.test/other');
});

test('native-only computer work leaves the browser idle', async () => {
    const { repl, messages } = setup(false, true, false, false);
    await repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true);
    const mark = messages.length;

    const result = await repl.execute('await cua.listApps()', signal(), 'List apps', true);
    expect(result.uiImage).toBeUndefined();
    expect(messages.slice(mark).filter(message => message.type === 'action')).toEqual([]);
});

test('an explicit navigation still opens its approved URL if control expires during approval', async () => {
    const { broker, messages } = setup(false, true, false, true, new BrowserBroker(2_000, undefined, 50));
    let activeAtApproval = false;
    const repl = new BrowserRepl(broker, owner, async origin => {
        if (origin === 'https://next.example') {
            activeAtApproval = !messages.some(message => message.type === 'end');
            await Bun.sleep(120);
        }
        return true;
    });
    await repl.execute('await tab.goto("https://example.test/"); await tab.goto("https://next.example/")', signal());

    expect(activeAtApproval).toBe(true);
    const opens = messages.flatMap(message =>
        message.type === 'action' && message.action.type === 'open' ? [message] : []
    );
    const ended = messages.find(message => message.type === 'end');
    expect(ended).toMatchObject({ leaseId: opens[0]?.leaseId });
    expect(opens[1]).toMatchObject({ action: { type: 'open', url: 'https://next.example/' } });
    expect(opens[1]?.leaseId).not.toBe(ended?.leaseId);
});

test('no-argument tab retains legacy observation and click options', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'let legacy = await cua.getTab(); await legacy.goto("https://example.test/"); await legacy.getAXState({mode:"interactive",full:true}); await legacy.click(2,{button:"left"})',
        signal(),
        'Legacy options',
        true
    );
    expect(browserActions(messages)).toContainEqual({ type: 'observe', mode: 'interactive', full: true });
    expect(browserActions(messages)).toContainEqual({ type: 'click', target: { ref: 2 }, button: 'left' });
});

test('CUA selects a controlled tab by URL and returns screenshot bytes in the persistent session', async () => {
    const { repl, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true);
    const selected = await repl.execute(
        'let chosen = await cua.getTab({url:"https://example.test/"},{browser:"iab"});',
        signal(),
        'Select',
        true
    );
    expect(selected.text).toContain('button');
    const shot = await repl.execute(
        'let pixels = await chosen.getScreenshot({emit:false}); [pixels[0],pixels[1],pixels[2],pixels[3]]',
        signal(),
        'Capture',
        true
    );
    expect(shot.text).toContain('[137,80,78,71]');
    expect(shot.image).toBeUndefined();
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
});

test('blank tabs expose metadata only and reattach for approved navigation', async () => {
    const { repl, messages } = setup();
    const created = await repl.execute(
        'let blank=await cua.createBrowserTab("iab"); blank.id',
        signal(),
        'Blank',
        true
    );
    expect(created.text).toContain('tab-1');
    expect(browserActions(messages)).toContainEqual({
        type: 'open',
        url: 'https://example.com/',
        newTab: true,
        blank: true,
    });
    expect(browserActions(messages).some(action => action.type === 'observe')).toBe(false);
    const listed = await repl.execute('await cua.listTabs({emit:false})', signal(), 'List', true);
    expect(listed.text).toContain('tab-1');
    expect(listed.text).not.toContain('about:blank');
    expect(listed.text).not.toContain('ownedBlank');
    await repl.execute(
        'let another=await cua.createBrowserTab("iab","https://example.test/other")',
        signal(),
        'Other',
        true
    );
    const rebound = await repl.execute(
        'let again=await cua.getTab("tab-1",{browser:"iab"}); again.id',
        signal(),
        'Rebind',
        true
    );
    expect(rebound.text).toContain('tab-1');
    expect(rebound.text).toContain('Blank tab is ready');
    await repl.execute('await again.markDeliverable(); await again.markHandoff()', signal(), 'Mark', true);
    const blankMarks = messages
        .flatMap(message =>
            message.type === 'native-computer' && message.name === 'browser_tabs' ? [JSON.parse(message.arguments)] : []
        )
        .filter(value => value.marker);
    expect(blankMarks.map(value => [value.tabId, value.marker])).toEqual([
        ['tab-1', 'deliverable'],
        ['tab-1', 'handoff'],
    ]);
    const marked = await repl.execute('await cua.listTabs({emit:false})', signal(), 'List marked', true);
    expect(marked.text).toContain('handoff');
    expect(browserActions(messages).some(action => action.type === 'handoff')).toBe(false);
    await repl.execute('await again.goto("https://example.test/approved")', signal(), 'Navigate', true);
    expect(browserActions(messages)).toContainEqual({
        type: 'open',
        url: 'https://example.test/approved',
        tabId: 'tab-1',
        navigateSelected: true,
    });
});

test('an owned blank tab can be rebound after JS state expires', async () => {
    const { broker } = setup();
    const first = new BrowserRepl(broker, owner, async () => true, 20);
    await first.execute('let blank=await cua.createBrowserTab("iab")', signal(), 'Blank', true);
    await new Promise(resolve => setTimeout(resolve, 60));
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: owner.chatId }, async () => true, 20);
    const rebound = await later.execute(
        'let recovered=await cua.getTab("tab-1",{browser:"iab"}); recovered.id',
        signal(),
        'Recover',
        true
    );
    expect(rebound.text).toContain('tab-1');
    expect(rebound.text).toContain('Blank tab is ready');
    await later.execute('await recovered.goto("https://example.test/approved")', signal(), 'Navigate', true);
});

test('blank tab navigation respects site denial without issuing navigation', async () => {
    const { repl, messages } = setup(false, false);
    await repl.execute('let blank=await cua.createBrowserTab("iab")', signal(), 'Blank', true);
    await expect(
        repl.execute('await blank.goto("https://example.test/private")', signal(), 'Deny', true)
    ).rejects.toThrow('Site access was denied');
    expect(browserActions(messages).some(action => action.type === 'navigate')).toBe(false);
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
});

test('blank tab refuses page content before navigation', async () => {
    const { repl, messages } = setup();
    await repl.execute('let blank=await cua.createBrowserTab("iab")', signal(), 'Blank', true);
    await expect(repl.execute('await blank.getScreenshot()', signal(), 'Read', true)).rejects.toThrow(
        'Blank tabs expose no content'
    );
    expect(browserActions(messages).some(action => action.type === 'screenshot')).toBe(false);
});

test('a bound browser tab sends text selection with its target and options', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'let a=await cua.createBrowserTab("iab","https://example.test/a"); let b=await cua.createBrowserTab("iab","https://example.test/b")',
        signal(),
        'Create',
        true
    );
    await repl.execute(
        'await a.selectText(2,"beta",{prefix:"alpha ",suffix:" end",selectionType:"cursor_after"}); await b.getAXState({emit:false})',
        signal(),
        'Select',
        true
    );
    expect(browserActions(messages)).toContainEqual({
        type: 'selectText',
        ref: 2,
        text: 'beta',
        prefix: 'alpha ',
        suffix: ' end',
        selectionType: 'cursor_after',
    });
    await expect(
        repl.execute('await a.performSecondaryAction(2,"AXShowMenu")', signal(), 'Action', true)
    ).rejects.toThrow('not supported');
});

test('bound tab paste and markers stay on their target without handing control off', async () => {
    const { repl, messages } = setup();
    await repl.execute('let a=await cua.createBrowserTab("iab","https://example.test/a")', signal(), 'Create', true);
    await repl.execute(
        'await a.paste(2,"<b>hello</b>",{format:"html"}); await a.markDeliverable(); await a.markHandoff()',
        signal(),
        'Paste and mark',
        true
    );
    const actions = browserActions(messages);
    expect(actions).toContainEqual({ type: 'paste', ref: 2, text: '<b>hello</b>', format: 'html' });
    expect(actions).toContainEqual({ type: 'markTab', marker: 'deliverable' });
    expect(actions).toContainEqual({ type: 'markTab', marker: 'handoff' });
    expect(actions.some(action => action.type === 'handoff')).toBe(false);
});

test('a bound tab closes without releasing a different controlled tab', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'let a=await cua.createBrowserTab("iab","https://example.test/a"); let b=await cua.createBrowserTab("iab","https://example.test/b")',
        signal(),
        'Create',
        true
    );
    await repl.execute('await a.close(); await b.getAXState({emit:false})', signal(), 'Close', true);
    const close = messages.find(message => message.type === 'native-computer' && message.name === 'browser_close_tab');
    expect(close?.type === 'native-computer' && JSON.parse(close.arguments)).toEqual({
        spaceId: 'chat-1',
        tabId: 'tab-1',
    });
    const tabs = await repl.execute('await cua.listTabs({emit:false})', signal(), 'Inventory', true);
    expect(tabs.text).not.toContain('tab-1');
    expect(tabs.text).toContain('tab-2');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(2);
});

test('CUA creates a first tab and binds its real desktop ID without reopening it', async () => {
    const { repl, messages } = setup();
    const created = await repl.execute(
        'let first=await cua.createBrowserTab("iab","https://example.test/"); first.id',
        signal(),
        'Create',
        true
    );
    expect(created.text).toContain('tab-1');
    expect(browserActions(messages)).toContainEqual({ type: 'open', url: 'https://example.test/', newTab: true });
    const selected = await repl.execute(
        'let again=await cua.getTab("tab-1",{browser:"iab"}); again.id',
        signal(),
        'Select',
        true
    );
    expect(selected.text).toContain('tab-1');
    const browser = await repl.execute(
        'let selectedBrowser=await cua.getBrowser({url:"https://example.test/"}); selectedBrowser.browserId',
        signal(),
        'Find browser',
        true
    );
    expect(browser.text).toContain('iab');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
    const second = await repl.execute(
        'let second=await cua.createBrowserTab("iab","https://example.test/other"); second.id',
        signal(),
        'Second',
        true
    );
    expect(second.text).toContain('tab-2');
    const both = await repl.execute('await cua.listTabs({emit:false})', signal(), 'Inventory', true);
    expect(both.text).toContain('tab-1');
    expect(both.text).toContain('tab-2');
    const switched = await repl.execute(
        'await first.getAXState(); await second.getAXState(); [first.id,second.id]',
        signal(),
        'Switch',
        true
    );
    expect(switched.text).toContain('["tab-1","tab-2"]');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(4);
    expect(browserActions(messages).filter(action => action.type === 'navigate')).toHaveLength(0);
});

test('a created tab remains bound when its initial observation fails', async () => {
    const { repl, messages, failAction } = setup();
    failAction('observe', 'Temporary observation failure');
    const result = await repl.execute(
        'let created=await cua.createBrowserTab("iab","https://example.test/"); created.id',
        signal(),
        'Create',
        true
    );
    expect(result.text).toContain('initial accessibility observation failed');
    expect(result.text).toContain('tab-1');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
    const recovery = await repl.execute(
        'await created.goto("https://example.test/"); await created.getAXState(); created.id',
        signal(),
        'Recover',
        true
    );
    expect(recovery.text).toContain('tab-1');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
});

test('a paused initial observation is not swallowed by tab creation', async () => {
    const { repl, messages, failAction } = setup();
    failAction('observe', BROWSER_ERROR.paused);
    await expect(
        repl.execute('await cua.createBrowserTab("iab","https://example.test/")', signal(), 'Create', true)
    ).rejects.toThrow(BROWSER_ERROR.paused);
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
    expect(browserActions(messages).filter(action => action.type === 'navigate')).toHaveLength(0);
});

test('a tab obtained without a reference exposes its ID after navigation and resume', async () => {
    const { broker, repl } = setup();
    const first = await repl.execute(
        'let handle=await cua.getTab(); await handle.goto("https://example.test/"); handle.id',
        signal(),
        'Open',
        true
    );
    expect(first.text).toContain('tab-1');
    broker.closeRun('run-1');
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    const resumed = await later.execute('await handle.getAXState(); handle.id', signal(), 'Resume', true);
    expect(resumed.text).toContain('tab-1');
});

test('CUA does not silently bind a different URL or an unsupported browser', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true);
    await expect(
        repl.execute('await cua.getTab({url:"https://other.test/"},{browser:"iab"})', signal(), 'Select', true)
    ).rejects.toThrow('No tab matches');
    await expect(repl.execute('await cua.getBrowser({id:"chrome"})', signal(), 'Browser', true)).rejects.toThrow(
        'not supported'
    );
});

test('tab selection checks the requested site before revealing whether it exists', async () => {
    const { repl, messages } = setup(false, false);
    await expect(
        repl.execute('await cua.getTab({url:"https://denied.test/private"})', signal(), 'Select', true)
    ).rejects.toThrow('Site access was denied');
    expect(messages.some(message => message.type === 'native-computer' && message.name === 'browser_tabs')).toBe(false);
});

test('concurrent tab actions bind the requested tab atomically', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'let a=await cua.createBrowserTab("iab","https://example.test/a"); let b=await cua.createBrowserTab("iab","https://example.test/b");',
        signal(),
        'Create',
        true
    );
    await repl.execute('await Promise.all([a.click(1),b.click(1)])', signal(), 'Click', true);
    await repl.execute(
        'await Promise.all([a.goto("https://example.test/a2"),b.goto("https://example.test/b2")])',
        signal(),
        'Navigate',
        true
    );
    await repl.execute(
        'await Promise.all([a.getScreenshot({emit:false}),b.getScreenshot({emit:false})]); "captured"',
        signal(),
        'Capture',
        true
    );
    const leaseTab = new Map<string, string>();
    const targets: Record<string, string[]> = { click: [], navigate: [], screenshot: [] };
    for (const message of messages) {
        if (message.type !== 'action') continue;
        if (message.action.type === 'open') {
            const tab = message.action.tabId ?? (message.action.url.endsWith('/a') ? 'tab-1' : 'tab-2');
            leaseTab.set(message.leaseId, tab);
        } else if (message.action.type in targets)
            targets[message.action.type].push(leaseTab.get(message.leaseId) ?? 'missing');
    }
    expect(targets.click).toEqual(['tab-1', 'tab-2']);
    expect(targets.navigate).toEqual(['tab-1', 'tab-2']);
    expect(targets.screenshot).toEqual(['tab-1', 'tab-2']);
});

test('CUA tab inventory returns approved space-scoped metadata', async () => {
    const { repl } = setup();
    const result = await repl.execute('await cua.listTabs({browser:"iab",emit:false})', signal(), 'List', true);
    expect(result.text).toContain('"id":"tab-1"');
    expect(result.text).toContain('"browserId":"iab"');
});

test('CUA tab inventory does not reveal a denied tab URL or title', async () => {
    const { repl } = setup(false, false);
    await expect(repl.execute('await cua.listTabs({browser:"iab"})', signal(), 'List', true)).rejects.toThrow(
        'Site access was denied'
    );
});

test('a retained tab resumes its previous page and can observe with the browser alpha approval', async () => {
    const { broker, repl, messages } = setup();
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    await repl.execute(
        'let saved = await cua.getTab(); await saved.goto("https://example.test/")',
        signal(),
        'First',
        true
    );
    broker.closeRun('run-1');
    expect((await later.execute('await saved.getAXState()', signal(), 'Second', true)).text).toContain('button');
    const opens = messages.filter(message => message.type === 'action' && message.action.type === 'open');
    expect(opens).toHaveLength(2);
    expect(opens[1]).toMatchObject({ runId: 'run-2', action: { type: 'open', resume: true } });
});

test('computer navigation still respects site approval denial', async () => {
    const { repl, messages } = setup(false, false);
    await expect(repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true)).rejects.toThrow(
        'Site access was denied'
    );
    expect(browserActions(messages)).toHaveLength(0);
});

test('resuming a saved page still checks site approval before observation', async () => {
    const { broker, repl, messages } = setup();
    await repl.execute(
        'let saved = await cua.getTab(); await saved.goto("https://example.test/")',
        signal(),
        'Open',
        true
    );
    broker.closeRun('run-1');
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => false);
    await expect(later.execute('await saved.getAXState()', signal(), 'Resume', true)).rejects.toThrow(
        'Site access was denied'
    );
    expect(
        messages.some(
            message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'observe'
        )
    ).toBe(false);
});

test('a resumed local file is revalidated against its selected identity', async () => {
    const { broker, repl, messages } = setup(false, true, true);
    await repl.execute('let saved = await cua.getTab(); await saved.attachSelected()', signal(), 'Attach', true);
    broker.closeRun('run-1');
    const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
    expect((await later.execute('await saved.getAXState()', signal(), 'Resume', true)).text).toContain('button');
    expect(
        messages.some(
            message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'context'
        )
    ).toBe(true);
});

test.each(['different generation', 'unverified desktop identity'])(
    'a resumed selected file refuses %s',
    async change => {
        const { broker, repl, messages, setContextLocal, setGeneration } = setup(false, true, true);
        await repl.execute('let saved = await cua.getTab(); await saved.attachSelected()', signal(), 'Attach', true);
        broker.closeRun('run-1');
        if (change === 'different generation') setGeneration(2);
        else setContextLocal(false);
        const later = new BrowserRepl(broker, { runId: 'run-2', chatId: 'chat-1' }, async () => true);
        await expect(later.execute('await saved.getAXState()', signal(), 'Resume', true)).rejects.toThrow();
        expect(
            messages.some(
                message => message.type === 'action' && message.runId === 'run-2' && message.action.type === 'observe'
            )
        ).toBe(false);
    }
);

test('idle expiry releases bindings without ending a page or interrupting an active call', async () => {
    const { broker, messages } = setup();
    const repl = new BrowserRepl(broker, owner, async () => true, 40);
    await repl.execute('let saved = 42; await tab.goto("https://example.test/")', signal(), 'Open', true);
    await repl.execute('await tab.wait(80); saved', signal(), 'Wait', true);
    expect((await repl.execute('saved', signal(), 'Still active', true)).text).toContain('42');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect((await repl.execute('typeof saved', signal(), 'Expired', true)).text).toContain('undefined');
    expect(messages.some(message => message.type === 'end')).toBe(false);
});

test('the session cap refuses new chats without evicting an existing session', async () => {
    const { broker } = setup();
    const first = new BrowserRepl(broker, { runId: 'run-1', chatId: 'one' }, async () => true, 10000, 1);
    const second = new BrowserRepl(broker, { runId: 'run-2', chatId: 'two' }, async () => true, 10000, 1);
    await first.execute('let old = 42', signal(), 'First', true);
    await expect(second.execute('let newer = 7', signal(), 'Second', true)).rejects.toThrow(
        'Too many computer sessions'
    );
    expect((await first.execute('old', signal(), 'Still retained', true)).text).toContain('42');
    const running = first.execute('await tab.wait(80)', signal(), 'Running', true);
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(second.execute('1', signal(), 'Concurrent', true)).rejects.toThrow('Too many computer sessions');
    await running;
});

test('stopping the broker interrupts a computer wait without a browser lease', async () => {
    const { broker, repl } = setup();
    const pending = repl.execute('await tab.wait(10000)', signal(), 'Wait', true);
    await new Promise(resolve => setTimeout(resolve, 40));
    broker.stop();
    await expect(pending).rejects.toThrow('Computer daemon stopped');
});

test('a call reports what it did and the page it opened', async () => {
    const { repl } = setup();
    const opened = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.click(2); await tab.scroll([5, 5], "down")',
        signal(),
        'Open and act'
    );
    expect(opened.operations).toEqual(['navigate', 'click', 'scroll', 'read']);
    expect(opened.navigation).toEqual({ url: 'https://example.test/', title: 'Example', tabId: 'tab-1' });
    const read = await repl.execute('await tab.getAXState()', signal(), 'Read');
    expect(read.operations).toEqual(['read']);
    expect(read.navigation).toBeUndefined();
});

test('a failed computer call keeps its context, and a name that failed to initialise can be declared again', async () => {
    const { repl } = setup();
    await repl.execute('let saved = 9', signal(), 'First', true);
    await expect(repl.execute('throw new Error("failed")', signal(), 'Fail', true)).rejects.toThrow('failed');
    expect((await repl.execute('saved', signal(), 'After failure', true)).text).toContain('9');
    await expect(
        repl.execute('const broken = await Promise.reject(new Error("no value"))', signal(), 'Fail on init', true)
    ).rejects.toThrow('no value');
    await expect(repl.execute('1 +', signal(), 'Syntax error', true)).rejects.toThrow('SyntaxError');
    expect((await repl.execute('const broken = saved + 1; broken', signal(), 'Declare again', true)).text).toContain(
        '10'
    );
});

test('a cancelled computer call discards its context', async () => {
    const { repl } = setup();
    await repl.execute('let kept = 9', signal(), 'First', true);
    const controller = new AbortController();
    const pending = repl.execute('await tab.wait(10000)', controller.signal, 'Wait', true);
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await expect(repl.execute('kept', signal(), 'After cancel', true)).rejects.toThrow();
    expect((await repl.execute('21 * 2', signal(), 'New session', true)).text).toContain('42');
});

test('a computer call can declare a top-level let or const again and return its result at the end', async () => {
    const { repl } = setup();
    await repl.execute('let page = 1; const list = [1, 2]', signal(), 'First', true);
    const second = await repl.execute(
        'let page = await Promise.resolve(page + 1); const list = [...list, 3];\nreturn { page, list };',
        signal(),
        'Second',
        true
    );
    expect(second.text).toContain('{"page":2,"list":[1,2,3]}');
    await expect(
        repl.execute('if (page) return 1; await Promise.resolve()', signal(), 'Early return', true)
    ).rejects.toThrow('must be its last statement');
    expect((await repl.execute('page', signal(), 'Still there', true)).text).toContain('2');
});

test('native app discovery and actions use the current chat desktop connection', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: { name: string; args: unknown }[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push({ name: message.name, args: JSON.parse(message.arguments) });
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({
                        content: [{ type: 'text', text: message.name === 'get_app_state' ? '[e3] Button' : 'done' }],
                        isError: false,
                    })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const output = await repl.execute(
        'let app = await cua.getApp("Fixture"); await app.getState(); await app.click("e3")',
        signal(),
        'Act',
        true
    );
    expect({ output: output.text.includes('Button'), calls }).toEqual({
        output: true,
        calls: [
            { name: 'get_app_state', args: { app: 'Fixture' } },
            { name: 'get_app_state', args: { app: 'Fixture' } },
            { name: 'click', args: { element_id: 'e3' } },
        ],
    });
});

test('native screenshot bytes and coordinate input work when the accessibility tree fails', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: { name: string; args: unknown }[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push({ name: message.name, args: JSON.parse(message.arguments) });
            const result =
                message.name === 'get_app_state'
                    ? { isError: true, content: [{ type: 'text', text: 'AX unavailable' }] }
                    : message.name === 'select_app_window'
                      ? { content: [{ type: 'text', text: '{"window_id":41,"width":100,"height":80}' }] }
                      : message.name === 'window_screenshot'
                        ? { content: [{ type: 'image', mimeType: 'image/png', data: png }] }
                        : { content: [{ type: 'text', text: 'sent' }] };
            queueMicrotask(() => broker.nativeReply(connection, message.actionId, JSON.stringify(result)));
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const result = await repl.execute(
        'let app = await cua.getApp("Fixture"); let image = await app.getScreenshot({emit:false}); await app.click([10,20]); await app.click([10,20],{mouseButton:"r",clickCount:2,key:"cmd+shift",durationMs:45}); await app.scroll([10,20],"down",{pixels:120}); [image[0], image.length]',
        signal(),
        'Screenshot and click',
        true
    );
    expect(result.text).toContain('[137,68]');
    expect(result.image).toBeUndefined();
    expect(calls).toContainEqual({ name: 'window_click', args: { app: 'Fixture', window_id: 41, x: 10, y: 20 } });
    expect(calls).toContainEqual({
        name: 'window_click',
        args: {
            app: 'Fixture',
            window_id: 41,
            x: 10,
            y: 20,
            mouse_button: 'right',
            click_count: 2,
            key: 'cmd+shift',
            duration_ms: 45,
        },
    });
    expect(calls).toContainEqual({
        name: 'window_scroll',
        args: { app: 'Fixture', window_id: 41, x: 10, y: 20, direction: 'down', pixels: 120 },
    });
    const invalid = await repl.execute(
        'let errors=[]; for (const fn of [()=>app.click([1,2],{key:"cmd+bogus"}),()=>app.click([1,2],{durationMs:-1}),()=>app.scroll([1,2],"down",{pixels:0}),()=>app.scroll([1,2],"down",101)]) { try { await fn() } catch(e) { errors.push(String(e)) } } errors.length',
        signal(),
        'Invalid options',
        true
    );
    expect(invalid.text).toContain('4');
    expect(calls.filter(call => call.name === 'window_click')).toHaveLength(2);
    expect(calls.filter(call => call.name === 'window_scroll')).toHaveLength(1);
    const emitted = await repl.execute('await nodeRepl.emitImage(image)', signal(), 'Emit screenshot', true);
    expect(emitted.image).toEqual({ mimeType: 'image/png', data: png });
    const emittedTwice = await repl.execute(
        'await nodeRepl.emitImage(await app.getScreenshot())',
        signal(),
        'Emit once',
        true
    );
    expect(emittedTwice.image).toEqual({ mimeType: 'image/png', data: png });
});

test('a long accessibility tree is cut when emitted and whole when returned', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const tree = `[e1] Window\n${'[e2] Button "Item"\n'.repeat(2000)}[e3] Button "Last"`;
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({ content: [{ type: 'text', text: tree }] })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const emitted = await repl.execute('let app = await cua.getApp("Fixture")', signal(), 'Bind', true);
    expect(emitted.text).toContain('Accessibility tree cut: 16000 of ');
    expect(emitted.text).not.toContain('Last');
    expect(emitted.text).not.toContain('Output truncated');
    const whole = await repl.execute('(await app.getAXState({emit:false})).includes("Last")', signal(), 'Whole', true);
    expect(whole.text).toContain('true');
});

test('an app with no window on this desktop gets a hint, and a scroll past its limit says what to use', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            const result =
                message.name === 'get_app_state'
                    ? { content: [{ type: 'text', text: 'Fixture [fixture] pid=1 frontmost=false windows=0' }] }
                    : {
                          isError: true,
                          content: [
                              { type: 'text', text: 'error: select one current app window from list_app_windows' },
                          ],
                      };
            queueMicrotask(() => broker.nativeReply(connection, message.actionId, JSON.stringify(result)));
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const bound = await repl.execute('let app = await cua.getApp("Fixture")', signal(), 'Bind', true);
    expect(bound.text).toContain('another desktop (Space)');
    const failure = await repl.execute('await app.getScreenshot()', signal(), 'Capture', true).catch(error => error);
    expect(String(failure)).toContain('select one current app window');
    expect(String(failure)).toContain('another desktop (Space)');
    const scroll = await repl
        .execute('await app.scroll([1, 2], "up", 200)', signal(), 'Scroll', true)
        .catch(error => error);
    expect(String(scroll)).toContain('{pixels: n}');
});

test('an agent can launch an installed app and bring a running one forward', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: { name: string; args: unknown }[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push({ name: message.name, args: JSON.parse(message.arguments) });
            const text =
                message.name === 'launch_app'
                    ? 'launched Notes (pid 7) with 1 window'
                    : message.name === 'activate_app'
                      ? 'activated Fixture (pid 9)'
                      : message.name === 'select_app_window'
                        ? '{"window_id":41,"width":100,"height":80}'
                        : 'Fixture windows=1';
            queueMicrotask(() =>
                broker.nativeReply(connection, message.actionId, JSON.stringify({ content: [{ type: 'text', text }] }))
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    const launched = await repl.execute(
        'await cua.launchApp("Notes", {waitSeconds: 5}); await cua.launchApp("com.apple.Notes")',
        signal(),
        'Launch',
        true
    );
    expect(launched.text).toContain('launched Notes (pid 7)');
    const activated = await repl.execute(
        'let app = await cua.getApp("Fixture"); await app.activate(); await app.click([1, 2])',
        signal(),
        'Activate',
        true
    );
    expect(activated.text).toContain('activated Fixture (pid 9)');
    expect(calls.map(call => call.name)).toEqual([
        'launch_app',
        'launch_app',
        'get_app_state',
        'activate_app',
        'select_app_window',
        'window_click',
    ]);
    expect(calls[0]).toEqual({ name: 'launch_app', args: { app: 'Notes', wait_seconds: 5 } });
    expect(calls[1]).toEqual({ name: 'launch_app', args: { app: 'com.apple.Notes' } });
    expect(calls[3]).toEqual({ name: 'activate_app', args: { app: 'Fixture' } });
});

test('a launch request with a bad app name or wait is refused before the desktop is asked', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type === 'native-computer') calls.push(message.name);
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    for (const code of [
        'await cua.launchApp("")',
        'await cua.launchApp(5)',
        'await cua.launchApp("Notes", {waitSeconds: 31})',
        'await cua.launchApp("Notes", {wait: 1})',
    ])
        await expect(repl.execute(code, signal(), 'Bad launch', true)).rejects.toThrow();
    expect(calls).toEqual([]);
});

test('numeric native references are not reused after another observation', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push(message.name);
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({
                        content: [{ type: 'text', text: '[e3] Button' }],
                    })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    await expect(
        repl.execute(
            'let app=await cua.getApp("Fixture"); let state=await app.getAXState({emit:false}); let old=Number(state.match(/\\d+/)[0]); await app.getAXState({emit:false}); await app.click(old)',
            signal(),
            'Stale reference',
            true
        )
    ).rejects.toThrow('stale or missing');
    expect(calls).not.toContain('click');
});

test('native target methods map focused input and fresh numeric elements to helper actions', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: { name: string; args: unknown }[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push({ name: message.name, args: JSON.parse(message.arguments) });
            const text = message.name === 'get_app_state' ? '[e123] TextField "Input" (focused)' : 'sent';
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({
                        content: [{ type: 'text', text }],
                    })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    await repl.execute(
        'let app=await cua.getApp("Fixture"); let state=await app.getAXState({emit:false}); let index=Number(state.match(/\\d+/)[0]); await app.typeText("hello"); await app.paste("<b>hello</b>",{format:"html"}); await app.pressKey("cmd+a"); await app.pressKey("cmd+a",{durationMs:90}); await app.setValue(index,"hello"); await app.selectText(index,"ell",{selectionType:"cursor_after"}); await app.click(index,{clickCount:2,mouseButton:"l"});',
        signal(),
        'Input',
        true
    );
    expect(calls).toContainEqual({ name: 'type_text', args: { element_id: 'e123', text: 'hello' } });
    expect(calls).toContainEqual({ name: 'paste', args: { element_id: 'e123', text: '<b>hello</b>', format: 'html' } });
    expect(calls).toContainEqual({ name: 'press_key', args: { element_id: 'e123', key: 'a', modifiers: ['cmd'] } });
    expect(calls).toContainEqual({
        name: 'press_key',
        args: { element_id: 'e123', key: 'a', modifiers: ['cmd'], duration_ms: 90 },
    });
    expect(calls).toContainEqual({ name: 'set_value', args: { element_id: 'e123', value: 'hello' } });
    expect(calls).toContainEqual({ name: 'click', args: { element_id: 'e123', click_count: 2 } });
    await expect(repl.execute('await app.click(index,{mouseButton:"right"})', signal(), 'Click', true)).rejects.toThrow(
        'Unsupported native element click options'
    );
    expect(calls).toContainEqual({
        name: 'select_text_exact',
        args: { element_id: 'e123', text: 'ell', selection_type: 'cursor_after' },
    });
});

test.each([1.5, '2', 0, 4])('native click refuses invalid click count %s before dispatch', async count => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const calls: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'native-computer') return;
            calls.push(message.name);
            queueMicrotask(() =>
                broker.nativeReply(
                    connection,
                    message.actionId,
                    JSON.stringify({
                        content: [{ type: 'text', text: '[e123] Button' }],
                    })
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    await expect(
        repl.execute(
            `let app=await cua.getApp("Fixture"); await app.click([1,2],{clickCount:${JSON.stringify(count)}})`,
            signal(),
            'Invalid click count',
            true
        )
    ).rejects.toThrow('clickCount must be an integer');
    expect(calls).not.toContain('window_click');
});

test('native app access refuses a non-index window before contacting the desktop', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const messages: string[] = [];
    const connection: BrowserConnection = {
        send: message => {
            messages.push(message.type);
            if (message.type === 'native-computer')
                queueMicrotask(() =>
                    broker.nativeReply(
                        connection,
                        message.actionId,
                        JSON.stringify({ content: [{ type: 'text', text: '[e3] Button' }] })
                    )
                );
        },
        close() {},
    };
    broker.connect(connection);
    const repl = new BrowserRepl(broker, owner);
    await repl.execute('let app = await cua.getApp("Finder")', signal(), 'Select', true);
    messages.length = 0;
    await expect(repl.execute('await app.getState({window:"agent"})', signal(), 'Read', true)).rejects.toThrow();
    expect(messages).toEqual([]);
});

test('cancelling a native call sends cancellation and permits a new session', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const messages: string[] = [];
    broker.connect({ send: message => messages.push(message.type), close() {} });
    const repl = new BrowserRepl(broker, owner);
    const controller = new AbortController();
    const call = repl.execute('await cua.listApps()', controller.signal, 'Read', true);
    while (!messages.includes('native-computer')) await new Promise(resolve => setTimeout(resolve, 1));
    controller.abort();
    await expect(call).rejects.toThrow();
    expect(messages).toContain('native-computer-cancel');
    expect((await repl.execute('6 * 7', signal(), 'Retry', true)).text).toContain('42');
});

test('a script opens, acts and receives a diff; the manual is sent once', async () => {
    const { repl, messages } = setup(false, true);
    const first = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.click(2); log("clicked");',
        signal()
    );
    const second = await repl.execute('return await tab.getAXState()', signal());
    expect({
        manual: first.text.includes('Browser JavaScript:'),
        secondManual: second.text.includes('Browser JavaScript:'),
        diff: first.text.includes('+ 2 button "Done"'),
        images: [first.image, second.image],
        actions: messages
            .filter(m => m.type === 'action' && m.action.type !== 'context')
            .map(m => m.type === 'action' && m.action.type),
    }).toEqual({
        manual: true,
        secondManual: false,
        diff: true,
        images: [undefined, undefined],
        actions: ['open', 'click', 'observe', 'observe'],
    });
});

test('the computer skill suppresses both manuals, preserving results and fallback guides', async () => {
    const { repl } = setup();
    const first = await repl.execute('6 * 7', signal(), 'Calculate', true, true);
    expect(first.text).toContain('42');
    expect(first.text).not.toContain('Computer JavaScript on macOS:');
    const browser = await repl.execute('return 7', signal(), 'Browser', false, true);
    expect(browser.text).toContain('7');
    expect(browser.text).not.toContain('Browser JavaScript:');
    const fallback = setup().repl;
    expect((await fallback.execute('6 * 7', signal(), 'Fallback', true)).text).toContain(
        'Computer JavaScript on macOS:'
    );
    expect((await fallback.execute('return 7', signal())).text).toContain('Browser JavaScript:');
});

test('computer_js omits its guide when the computer skill is available', async () => {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const tool = browserTools(broker, { id: 'run-1', chatId: 'chat-1' } as never, undefined, undefined, true)[0]!;
    const result = await tool.execute({ title: 'Result', code: 'return 7' }, signal());
    expect(String(result)).toContain('7');
    expect(String(result)).not.toContain('Computer JavaScript on macOS:');
});

test('navigation and actions return useful outcomes when the desktop supplies only metadata', async () => {
    const { repl } = setup(true);
    const navigation = await repl.execute('return await tab.goto("https://example.test/")', signal());
    const action = await repl.execute('return await tab.click(2)', signal());
    expect(navigation.text).toContain('Page: Example\nURL: https://example.test/\nGeneration: 1');
    expect(action.text).toContain('click sent');
});

test('the user selected page can be attached without granting file navigation', async () => {
    const { repl, messages } = setup(false, true, true);
    await repl.execute('await tab.attachSelected();', signal());
    await expect(repl.execute('await tab.goto("file:///etc/passwd")', signal())).rejects.toThrow();
    const actions = messages.filter(m => m.type === 'action').map(m => m.action);
    expect(actions[0]).toMatchObject({ type: 'open', attachSelected: true });
    expect(actions.some(a => a.type === 'navigate')).toBe(false);
});

test('the requested screenshots are returned to the model without a single-screenshot limit', async () => {
    const { repl } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); const a = await tab.screenshot(); await tab.scroll([5, 5], "down"); const b = await tab.screenshot(); return [a, b];',
        signal()
    );
    expect(result.image).toEqual({ mimeType: 'image/png', data: png });
    expect(result.images).toEqual([
        { mimeType: 'image/png', data: png },
        { mimeType: 'image/png', data: png },
    ]);
});

test('attachSelected releases any existing lease and surfaces noSelectedPage when nothing is selected', async () => {
    const { repl, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/");', signal());
    await repl.execute('await tab.attachSelected();', signal());
    const opens = messages.flatMap(message =>
        message.type === 'action' && message.action.type === 'open' ? [message.action] : []
    );
    expect(opens).toEqual([
        { type: 'open', url: 'https://example.test/' },
        { type: 'open', url: 'https://example.com/', attachSelected: true },
    ]);
    expect(messages.some(m => m.type === 'end')).toBe(true);
    const errBroker = new BrowserBroker();
    brokers.push(errBroker);
    const errConnection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            queueMicrotask(() =>
                errBroker.reply(
                    errConnection,
                    message.leaseId,
                    message.actionId,
                    undefined,
                    BROWSER_ERROR.noSelectedPage
                )
            );
        },
        close() {},
    };
    errBroker.connect(errConnection);
    errBroker.hello(errConnection, {
        type: 'hello',
        version: BROWSER_CONTRACT_VERSION,
        actions: [...BROWSER_ACTION_TYPES],
    });
    const noPageRepl = new BrowserRepl(errBroker, owner, async () => true);
    await expect(noPageRepl.execute('await tab.attachSelected();', signal())).rejects.toThrow(
        BROWSER_ERROR.noSelectedPage
    );
});

test('the sandbox rejects dynamic code and stops runaway scripts without losing the lease', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/");', signal());
    await expect(repl.execute('while (true) {}', signal())).rejects.toThrow();
    await expect(repl.execute('return await tab.getAXState()', signal())).resolves.toMatchObject({
        text: '+ 2 button "Done"',
    });
    await expect(repl.execute('return Function("return 1")()', signal())).rejects.toThrow();
});

test('find after a click does not replace a fresh observation', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'await tab.goto("https://example.test/"); await tab.click(2); await tab.find({role:"button"});',
        signal()
    );
    expect(browserActions(messages).map(action => action.type)).toEqual(['open', 'click', 'find', 'observe']);
});

test('options cannot turn another method into a screenshot', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.find({type:"screenshot"});',
        signal()
    );
    expect({ image: result.image, actions: browserActions(messages).map(action => action.type) }).toEqual({
        image: undefined,
        actions: ['open', 'find', 'observe'],
    });
});

test('the manual accompanies an initial failure only once', async () => {
    const { repl } = setup();
    await expect(repl.execute('throw new Error("oops")', signal())).rejects.toThrow('Browser JavaScript:');
    const result = await repl.execute('return "ready"', signal());
    expect(result.text).toBe('ready');
});

test('a first denied site includes the guide and the denial, without repeating the guide', async () => {
    const { repl } = setup(false, false);
    const error = await repl.execute('await tab.goto("https://example.test/")', signal()).then(
        () => '',
        reason => String(reason)
    );
    const next = await repl.execute('return "ready"', signal());
    expect(error).toContain('Site access was denied');
    expect(error).toContain('Browser JavaScript:');
    expect(next.text).toBe('ready');
});

test('the guide examples execute in separate calls with a shared page', async () => {
    const { repl, messages } = setup(false, true);
    const first = await repl.execute(
        'await tab.goto("https://example.test/"); return await tab.getAXState();',
        signal()
    );
    const next = await repl.execute('await tab.click(2); return await tab.getAXState();', signal());
    expect(first.text).toContain('+ 2 button "Done"');
    expect(next.text).toBe('+ 2 button "Done"');
    expect(
        messages
            .filter(m => m.type === 'action' && m.action.type !== 'context')
            .map(m => m.type === 'action' && m.action.type)
    ).toEqual(['open', 'observe', 'click', 'observe']);
});

test('a large first result preserves the guide and useful output within the limit', async () => {
    const { repl } = setup();
    const result = await repl.execute('return "result:" + "x".repeat(30000)', signal());
    expect(result.text.length).toBeLessThanOrEqual(24000);
    expect(result.text).toContain('Browser JavaScript:');
    expect(result.text).toContain('result:');
    expect(result.text).toContain('Output truncated');
});

test('handoff ends the script before it can perform another action', async () => {
    const { repl, messages } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); await tab.requestUserTakeover("authentication"); await tab.click(2);',
        signal()
    );
    expect({
        text: result.text.includes('handoff'),
        actions: browserActions(messages).map(action => action.type),
    }).toEqual({ text: true, actions: ['open', 'handoff'] });
});

test('the sandbox allocation limit leaves the tab usable', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(
        repl.execute('const a = []; while (true) a.push(new ArrayBuffer(1024 * 1024))', signal())
    ).rejects.toThrow();
    expect((await repl.execute('return await tab.getAXState()', signal())).text).toBe('+ 2 button "Done"');
});

test('the action limit stops a script that catches errors', async () => {
    const { repl, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(
        repl.execute('for (let i = 0; i < 210; i++) { try { await tab.find({}); } catch (e) {} }', signal())
    ).rejects.toThrow('200 actions');
    expect(messages.filter(m => m.type === 'action' && m.action.type === 'find')).toHaveLength(200);
});

test('output is bounded without splitting a character', async () => {
    const { repl } = setup();
    const result = await repl.execute('return "😀".repeat(20000)', signal());
    expect(result.text.length).toBeGreaterThanOrEqual(23999);
    expect(result.text.length).toBeLessThanOrEqual(24000);
    expect(result.text).toContain('Output truncated');
    expect(result.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('Stop interrupts a pending action even when the script catches it', async () => {
    const broker = new BrowserBroker();
    let pending: Extract<BrowserRequest, { type: 'action' }> | undefined;
    let attemptedClick = false;
    let initialObserve = true;
    let signalRequest: () => void = () => {};
    const received = new Promise<void>(resolve => {
        signalRequest = resolve;
    });
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            if (message.action.type === 'context') {
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        generation: '00000000-0000-4000-8000-000000000001',
                        top: {
                            kind: 'site',
                            origin: 'https://example.test',
                            generation: '00000000-0000-4000-8000-000000000002',
                        },
                        frames: [],
                        complete: false,
                    })
                );
                return;
            }
            if (message.action.type === 'click') attemptedClick = true;
            if (
                message.action.type === 'open' ||
                message.action.type === 'screenshot' ||
                (message.action.type === 'observe' && initialObserve)
            ) {
                if (message.action.type === 'observe') initialObserve = false;
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        url: 'https://example.test/',
                        title: 'Example',
                        generation: 1,
                    })
                );
            } else {
                pending = message;
                signalRequest();
            }
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const running = repl.execute('try { await tab.getAXState(); } catch (e) {} await tab.click(1)', signal());
    await received;
    broker.state(connection, pending!.leaseId, 'paused');
    await expect(running).rejects.toThrow();
    expect(attemptedClick).toBe(false);
});

test('an error after an action includes the fresh diff', async () => {
    const { repl } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    await expect(repl.execute('await tab.click(2); throw Error("failure")', signal())).rejects.toThrow(
        '+ 2 button "Done"'
    );
});

test('concurrent script actions run in order', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'await tab.goto("https://example.test/"); await Promise.all([tab.click(1), tab.click(2)]);',
        signal()
    );
    expect(browserActions(messages)).toEqual([
        { type: 'open', url: 'https://example.test/' },
        { type: 'click', target: { ref: 1 } },
        { type: 'click', target: { ref: 2 } },
        { type: 'observe' },
    ]);
});

test('handoff output is clipped to the same limit', async () => {
    const { repl } = setup();
    const result = await repl.execute(
        'await tab.goto("https://example.test/"); log("x".repeat(30000)); await tab.requestUserTakeover("other");',
        signal()
    );
    expect({
        length: result.text.length,
        clipped: result.text.includes('Output truncated'),
        handoff: result.text.includes('handoff'),
    }).toEqual({
        length: 24000,
        clipped: true,
        handoff: true,
    });
});

test('cancellation rejects a pending browser action and ignores its late result', async () => {
    const broker = new BrowserBroker();
    let pending: Extract<BrowserRequest, { type: 'action' }> | undefined;
    let ready: () => void = () => {};
    const received = new Promise<void>(resolve => {
        ready = resolve;
    });
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            pending = message;
            ready();
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    const controller = new AbortController();
    const running = repl.execute('await tab.goto("https://example.test/")', controller.signal);
    await received;
    controller.abort();
    broker.reply(connection, pending!.leaseId, pending!.actionId, {
        url: 'https://example.test/',
        title: 'Example',
        generation: 1,
    });
    await expect(running).rejects.toThrow('cancelled');
    expect(broker.valid(owner, pending!.leaseId)).toBe(false);
});

test('Stop interrupts a timer wait and preserves the paused lease', async () => {
    const { repl, broker, connection, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const opened = messages.find(m => m.type === 'action');
    if (!opened || opened.type !== 'action') throw new Error('Missing open');
    const running = repl.execute('await tab.wait(10000); await tab.click(1)', signal());
    await new Promise(resolve => setTimeout(resolve, 30));
    broker.state(connection, opened.leaseId, 'paused');
    await expect(running).rejects.toThrow();
    expect({
        valid: broker.valid(owner, opened.leaseId),
        clicks: messages.filter(m => m.type === 'action' && m.action.type === 'click').length,
    }).toEqual({ valid: true, clicks: 0 });
});

test('a call cannot run while the lease was already paused', async () => {
    const { repl, broker, connection, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const opened = messages.find(m => m.type === 'action');
    if (!opened || opened.type !== 'action') throw new Error('Missing open');
    broker.state(connection, opened.leaseId, 'paused');
    await expect(repl.execute('await tab.wait(10000); return "finished"', signal())).rejects.toThrow();
});

test('after manual input interrupts a click the script can read the same tab and continue', async () => {
    const { repl, messages, failAction, selectTab } = setup();
    await repl.execute('let page=await cua.getTab(); await page.goto("https://example.test/")', signal(), 'Open', true);
    selectTab('tab-1', 'https://example.test/new-section');
    failAction('click', 'The user interacted with this tab. Read the current page before continuing.');
    const recovered = await repl.execute(
        `let interruption;
         try { await tab.click(1); } catch (error) { interruption = error.message; }
         const state = await page.getAXState();
         return { interruption, state, tabId: page.id };`,
        signal(),
        'Continue',
        true
    );
    expect(recovered.text).toContain('The user interacted with this tab. Read the current page before continuing.');
    expect(recovered.text).toContain('button');
    expect(recovered.text).toContain('tab-1');
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
    expect(browserActions(messages).filter(action => action.type === 'click')).toHaveLength(1);
});

test('the desktop open refusal reaches the script unchanged', async () => {
    const broker = new BrowserBroker();
    const connection: BrowserConnection = {
        send(message) {
            if (message.type === 'action')
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        undefined,
                        'Browser control is unavailable for remote environments'
                    )
                );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    await expect(repl.execute('await tab.goto("https://example.test/")', signal())).rejects.toThrow(
        'Browser control is unavailable for remote environments'
    );
});

test('a new tab can open after the desktop rejects the first open as hidden', async () => {
    const broker = new BrowserBroker();
    let hidden = true;
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            queueMicrotask(() => {
                const result = { url: 'https://example.test/', title: 'Example', generation: 1 };
                broker.reply(
                    connection,
                    message.leaseId,
                    message.actionId,
                    result,
                    hidden ? BROWSER_ERROR.tabHidden : undefined
                );
            });
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    try {
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(BROWSER_ERROR.tabHidden);
        hidden = false;
        const opened = await broker.open(owner, 'https://example.test/', signal(), { newTab: true });
        expect(opened.result.url).toBe('https://example.test/');
    } finally {
        broker.disconnect(connection);
    }
});

test('the sandbox exposes no host filesystem, process, network or dynamic constructors', async () => {
    const { repl } = setup();
    const result = await repl.execute(
        'return [typeof process, typeof require, typeof fetch, typeof WebSocket]',
        signal()
    );
    expect(JSON.parse(result.text.slice(result.text.lastIndexOf('\n') + 1))).toEqual([
        'undefined',
        'undefined',
        'undefined',
        'undefined',
    ]);
    await expect(repl.execute('return (async function(){}).constructor("return 1")()', signal())).rejects.toThrow();
});

test('a tab draws its page at a chosen size, back to the panel, and reads the size without a read of the page', async () => {
    const { repl, messages } = setup();
    await repl.execute(
        'await tab.goto("https://example.test/"); await tab.setViewport({width:393,height:852,mobile:true,deviceScaleFactor:3}); await tab.setViewport({width:1000,height:700}); await tab.resetViewport()',
        signal(),
        'Size',
        true
    );
    const actions = browserActions(messages);
    expect(actions).toContainEqual({ type: 'viewport', width: 393, height: 852, mobile: true, deviceScaleFactor: 3 });
    expect(actions).toContainEqual({ type: 'viewport', width: 1000, height: 700 });
    expect(actions).toContainEqual({ type: 'viewport', reset: true });
    // A change of size is an action: the page is read after it, as after a click.
    expect(actions.at(-1)?.type).toBe('observe');
    const before = actions.length;
    const read = await repl.execute('return await tab.getViewport()', signal(), 'Read size', true);
    expect(read.text).toContain('"width":393');
    expect(read.text).toContain('"emulated":true');
    expect(browserActions(messages).slice(before)).toEqual([{ type: 'viewport' }]);
});

test('a bound tab and the tab of cua.getTab carry the same viewport methods', async () => {
    const { repl, messages } = setup();
    await repl.execute('let a=await cua.createBrowserTab("iab","https://example.test/a")', signal(), 'Create', true);
    await repl.execute(
        'await a.setViewport({width:412,height:915,mobile:true,deviceScaleFactor:2.625}); await a.resetViewport()',
        signal(),
        'Size',
        true
    );
    expect(browserActions(messages)).toContainEqual({
        type: 'viewport',
        width: 412,
        height: 915,
        mobile: true,
        deviceScaleFactor: 2.625,
    });
    expect(browserActions(messages)).toContainEqual({ type: 'viewport', reset: true });
    const viewport = await repl.execute('let view=await a.getViewport(); view.height', signal(), 'Read', true);
    expect(viewport.text).toContain('852');
    const compat = await repl.execute(
        'let page=await cua.getTab(); await page.setViewport({width:800,height:600}); await page.getViewport()',
        signal(),
        'Legacy',
        true
    );
    expect(compat.text).toContain('393');
    expect(browserActions(messages)).toContainEqual({ type: 'viewport', width: 800, height: 600 });
});

test('a size that is not a whole number in range is refused before it leaves the script', async () => {
    const { repl, messages } = setup();
    await repl.execute('await tab.goto("https://example.test/")', signal(), 'Open', true);
    const before = browserActions(messages).length;
    const refused: [string, string][] = [
        ['{width:100,height:800}', 'Viewport width must be a whole number from 200 to 3840'],
        ['{width:800,height:3841}', 'Viewport height must be a whole number from 200 to 3840'],
        ['{width:800.5,height:600}', 'Viewport width'],
        ['{width:"800",height:600}', 'Viewport width'],
        ['{width:800}', 'Viewport height'],
        ['{width:800,height:600,mobile:"yes"}', 'Viewport mobile must be true or false'],
        ['{width:800,height:600,deviceScaleFactor:5}', 'Viewport deviceScaleFactor must be a number from 1 to 4'],
        ['{width:800,height:600,deviceScaleFactor:NaN}', 'Viewport deviceScaleFactor'],
        ['{width:800,height:600,orientation:"landscape"}', 'Invalid viewport options'],
        ['undefined', 'Invalid viewport options'],
        ['[800,600]', 'Invalid viewport options'],
    ];
    for (const [options, message] of refused)
        await expect(repl.execute(`await tab.setViewport(${options})`, signal(), 'Size', true)).rejects.toThrow(
            message
        );
    expect(browserActions(messages)).toHaveLength(before);
});

test('a blank tab has no size to set until it is navigated', async () => {
    const { repl, messages } = setup();
    await repl.execute('let blank=await cua.createBrowserTab("iab")', signal(), 'Blank', true);
    await expect(
        repl.execute('await blank.setViewport({width:800,height:600})', signal(), 'Size', true)
    ).rejects.toThrow('Blank tabs expose no content');
    expect(browserActions(messages).some(action => action.type === 'viewport')).toBe(false);
});

test('only automatic navigation thumbnails carry the daemon capture fallback', async () => {
    const { repl, messages } = setup(false, true, false, false);
    await repl.execute('await tab.goto("https://example.test/")', signal());
    const navigationCapture = messages.filter(
        message => message.type === 'action' && message.action.type === 'screenshot'
    );
    expect(navigationCapture).toHaveLength(1);
    expect(navigationCapture[0]).toMatchObject({ navigationThumbnail: true });
    messages.length = 0;
    await repl.execute('await tab.screenshot()', signal());
    const explicitCapture = messages.filter(
        message => message.type === 'action' && message.action.type === 'screenshot'
    );
    expect(explicitCapture).toHaveLength(2);
    expect(explicitCapture.every(message => !('navigationThumbnail' in message))).toBe(true);
    await expect(repl.execute('await tab.screenshot({navigationThumbnail:true})', signal())).rejects.toThrow();
});

test('surfaces safe contract errors from desktop through the REPL while masking unknown strings', async () => {
    const broker = new BrowserBroker();
    let nextError = '';
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            queueMicrotask(() => broker.reply(connection, message.leaseId, message.actionId, undefined, nextError));
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, owner, async () => true);
    for (const [raw, expected] of [
        [BROWSER_ERROR.otherChat, BROWSER_ERROR.otherChat],
        [BROWSER_ERROR.debuggerUnavailable, BROWSER_ERROR.debuggerUnavailable],
        [BROWSER_ERROR.localAttachmentRequired, BROWSER_ERROR.localAttachmentRequired],
        [BROWSER_ERROR.optionUnavailable, BROWSER_ERROR.optionUnavailable],
        [BROWSER_ERROR.dialogOpen, BROWSER_ERROR.dialogOpen],
        ['https://secret.example/leaked', 'Browser action failed'],
    ]) {
        nextError = raw;
        await expect(repl.execute('await tab.attachSelected()', signal())).rejects.toThrow(expected);
    }
});

test('adopts the explicit opening after origin approval and refuses fallback after revoke', async () => {
    const { broker, connection, messages } = setup();
    const origins: string[] = [];
    const repl = new BrowserRepl(broker, owner, async origin => {
        origins.push(origin);
        return true;
    });
    const opening = await broker.openAttached(owner, owner.chatId, 'https://example.test/', signal(), connection, {
        type: 'hello',
        version: BROWSER_CONTRACT_VERSION,
        actions: [...BROWSER_ACTION_TYPES],
    });
    await repl.execute('return await tab.getAXState()', signal());
    expect(origins).toEqual(['https://example.test']);
    expect(browserActions(messages).filter(action => action.type === 'open')).toHaveLength(1);
    expect(broker.selectedAttachedOpening.bind(broker, owner)).toThrow('unavailable');
    const inventoryBefore = messages.filter(message => message.type === 'native-computer').length;
    await expect(repl.execute('await cua.listTabs()', signal(), 'List', true)).rejects.toThrow('unsupported');
    expect(messages.filter(message => message.type === 'native-computer')).toHaveLength(inventoryBefore);
    broker.releaseAttachment(connection);
    await expect(broker.open(owner, 'https://other.test/', signal())).rejects.toThrow('already has an attachment');
    await expect(repl.execute('await tab.goto("https://other.test/")', signal())).rejects.toThrow('unavailable');
    expect(broker.valid(owner, opening.leaseId)).toBe(false);
});

test('denies an explicit opening before exposing content when origin approval is refused', async () => {
    const { broker, connection, messages } = setup();
    await broker.openAttached(owner, owner.chatId, 'https://example.test/', signal(), connection, {
        type: 'hello',
        version: BROWSER_CONTRACT_VERSION,
        actions: [...BROWSER_ACTION_TYPES],
    });
    const repl = new BrowserRepl(broker, owner, async () => false);
    await expect(repl.execute('return await tab.getAXState()', signal())).rejects.toThrow('Site access was denied');
    expect(browserActions(messages).some(action => action.type === 'observe')).toBe(false);
});
