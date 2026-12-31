import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_DISABLED_MESSAGE } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { BrowserRepl } from '../src/browser/repl';
import { getProject } from '../src/db/projects';
import { browserTools } from '../src/runs/browser-tools';
import { computerUsePrompt } from '../src/runs/prompts';
import { toolsFor } from '../src/runs/tools';
import { cleanTempDirs, startHarness, tempDir, toolDeps } from './helpers';

import type { BrowserRequest } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const OFF = 'The built-in browser is turned off in Settings';
const owner = { runId: 'run-1', chatId: 'chat-1' };
const signal = () => new AbortController().signal;
const brokers: BrowserBroker[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
    for (const broker of brokers.splice(0)) broker.stop();
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A desktop that answers every native app call and every browser action, and records what it was asked. */
function desktop() {
    const broker = new BrowserBroker();
    brokers.push(broker);
    const sent: BrowserRequest[] = [];
    const connection: BrowserConnection = {
        send(message) {
            sent.push(message);
            if (message.type === 'native-computer') {
                // The tab inventory answers with its own JSON; the app calls answer with MCP content.
                const body =
                    message.name === 'browser_tabs'
                        ? '[]'
                        : JSON.stringify({
                              content: [
                                  {
                                      type: 'text',
                                      text:
                                          message.name === 'list_apps_structured'
                                              ? JSON.stringify([{ name: 'Fixture' }])
                                              : 'done',
                                  },
                              ],
                              isError: false,
                          });
                queueMicrotask(() => broker.nativeReply(connection, message.actionId, body));
            }
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    return { broker, sent };
}

describe('computer_js with the built-in browser turned off', () => {
    test.each([
        ['cua.getBrowser()', 'await cua.getBrowser()'],
        ['cua.listBrowsers()', 'await cua.listBrowsers()'],
        ['cua.listTabs()', 'await cua.listTabs()'],
        ['cua.getTab()', 'let page = await cua.getTab(); await page.getAXState()'],
        ['cua.getTab(id)', 'await cua.getTab("tab-1")'],
        ['cua.createBrowserTab()', 'await cua.createBrowserTab("iab", "https://example.test/")'],
        ['tab.goto()', 'await tab.goto("https://example.test/")'],
    ])('%s refuses with the Settings message and never reaches the desktop', async (_name, code) => {
        const { broker, sent } = desktop();
        const repl = new BrowserRepl(
            broker,
            owner,
            async () => true,
            undefined,
            undefined,
            () => false
        );
        await expect(repl.execute(code, signal(), 'Browser', true)).rejects.toThrow(OFF);
        expect(sent).toEqual([]);
    });

    test('native macOS apps keep working', async () => {
        const { broker, sent } = desktop();
        const repl = new BrowserRepl(
            broker,
            owner,
            async () => true,
            undefined,
            undefined,
            () => false
        );
        const result = await repl.execute(
            'let apps = await cua.listApps({emit:false}); let app = await cua.getApp("Fixture"); await app.click("e3"); apps.length',
            signal(),
            'Apps',
            true
        );
        expect(result.text).toContain('1');
        expect(sent.map(message => message.type === 'native-computer' && message.name)).toEqual([
            'list_apps_structured',
            'get_app_state',
            'click',
        ]);
    });

    test('the switch is read at every call, so turning it back on restores the browser in the same chat', async () => {
        const { broker } = desktop();
        let enabled = false;
        const repl = new BrowserRepl(
            broker,
            owner,
            async () => true,
            undefined,
            undefined,
            () => enabled
        );
        await expect(repl.execute('await cua.listTabs({emit:false})', signal(), 'Off', true)).rejects.toThrow(OFF);
        enabled = true;
        expect((await repl.execute('await cua.listTabs({emit:false})', signal(), 'On', true)).text).toContain('[]');
        enabled = false;
        await expect(repl.execute('await cua.listTabs({emit:false})', signal(), 'Off again', true)).rejects.toThrow(
            OFF
        );
    });

    test('a failed browser call leaves the script bindings that the native part uses', async () => {
        const { broker } = desktop();
        const repl = new BrowserRepl(
            broker,
            owner,
            async () => true,
            undefined,
            undefined,
            () => false
        );
        await repl.execute('let answer = 41', signal(), 'Set', true);
        await expect(repl.execute('await cua.listTabs()', signal(), 'Browser', true)).rejects.toThrow(OFF);
        expect((await repl.execute('answer + 1', signal(), 'Read', true)).text).toContain('42');
    });

    test('the first call tells nothing about the browser, and with the browser on it still does', async () => {
        const off = new BrowserRepl(
            desktop().broker,
            owner,
            async () => true,
            undefined,
            undefined,
            () => false
        );
        const offText = (await off.execute('6 * 7', signal(), 'Off', true)).text;
        expect(offText).toContain('Computer JavaScript on macOS:');
        expect(offText).not.toContain('embedded browser');
        expect(offText).not.toContain('Browser JavaScript:');
        const on = new BrowserRepl(desktop().broker, owner, async () => true);
        const onText = (await on.execute('6 * 7', signal(), 'On', true)).text;
        expect(onText).toContain('The embedded browser facade is available as await cua.getTab()');
        expect(onText).toContain('Browser JavaScript:');
    });
});

describe('the browser tools', () => {
    const run = { id: 'run-1', chatId: 'chat-1' } as never;

    test('only computer_js is registered and its description reflects the browser switch', () => {
        const { broker } = desktop();
        const off = browserTools(broker, run, undefined, undefined, false, () => false);
        expect(off.map(tool => tool.name)).toEqual(['computer_js']);
        expect(off[0]!.description).toContain(OFF);
        expect(off[0]!.description).not.toContain('embedded browser');
        expect(off[0]!.description).toContain('cua.listApps()');
        const withSkill = browserTools(broker, run, undefined, undefined, true, () => false);
        expect(withSkill[0]!.description).toContain(OFF);
        expect(withSkill[0]!.description).not.toContain('embedded browser');
        const on = browserTools(broker, run, undefined, undefined, false, () => true);
        expect(on.map(tool => tool.name)).toEqual(['computer_js']);
        expect(on[0]!.description).toContain('embedded browser');
    });

    test('computer_js refuses browser actions as soon as the switch turns off', async () => {
        const { broker, sent } = desktop();
        let enabled = true;
        const [computer] = browserTools(broker, run, undefined, undefined, false, () => enabled);
        expect(String(await computer!.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal()))).toContain(
            '[]'
        );
        enabled = false;
        await expect(computer!.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal())).rejects.toThrow(OFF);
        const asked = sent.length;
        enabled = true;
        expect(String(await computer!.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal()))).toContain(
            '[]'
        );
        expect(sent.length).toBeGreaterThan(asked);
    });
});

describe('toolsFor and the system prompt follow the stored switch', () => {
    async function chatRun() {
        const h = await startHarness();
        harnesses.push(h);
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { store, runs } = h.daemon.services;
        const run = runs.createRun({
            project: getProject(store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Plan',
        });
        return { h, run, runs };
    }

    test('toolsFor leaves out the browser MCP tool and computer_js follows the stored switch', async () => {
        const { h, run, runs } = await chatRun();
        const { broker } = desktop();
        const names = () =>
            toolsFor({ ...toolDeps(h.daemon.services), browser: broker }, run, runs.modeOf(run)).map(tool => tool.name);
        expect(names()).not.toContain('browser');
        expect(names()).toContain('computer_js');
        h.store.db.query("INSERT INTO app_settings (key, value) VALUES ('browserEnabled', 'false')").run();
        expect(names()).not.toContain('browser');
        expect(names()).toContain('computer_js');
        const computer = toolsFor({ ...toolDeps(h.daemon.services), browser: broker }, run, runs.modeOf(run)).find(
            tool => tool.name === 'computer_js'
        )!;
        await expect(computer.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal())).rejects.toThrow(OFF);
        h.store.db.query("UPDATE app_settings SET value = 'true' WHERE key = 'browserEnabled'").run();
        expect(String(await computer.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal()))).toContain(
            '[]'
        );
    });

    test('a computer_js tool built while the switch was on refuses browser actions once the setting turns off', async () => {
        const { h, run, runs } = await chatRun();
        const { broker } = desktop();
        const tools = toolsFor({ ...toolDeps(h.daemon.services), browser: broker }, run, runs.modeOf(run));
        const computer = tools.find(tool => tool.name === 'computer_js')!;
        h.store.db.query("INSERT INTO app_settings (key, value) VALUES ('browserEnabled', 'false')").run();
        await expect(computer.execute({ title: 'Tabs', code: 'await cua.listTabs()' }, signal())).rejects.toThrow(OFF);
    });

    test('the computer-use prompt does not promise the browser while it is off', () => {
        const dir = tempDir();
        mkdirSync(join(dir, 'skills', 'computer-use'), { recursive: true });
        writeFileSync(join(dir, 'skills', 'computer-use', 'SKILL.md'), '# Computer use');
        const on = computerUsePrompt(dir, true);
        expect(on).toContain('For website interaction');
        expect(on).toContain('interaction with a macOS app');
        expect(on).toContain('unless the user chose another browser');
        expect(computerUsePrompt(dir, true, true)).toBe(on);
        const off = computerUsePrompt(dir, true, false);
        expect(off).toContain(join(dir, 'skills', 'computer-use', 'SKILL.md'));
        expect(off).toContain(BROWSER_DISABLED_MESSAGE);
        expect(off).toContain('macOS app');
        expect(off).not.toContain('For website interaction');
        expect(off).not.toContain('Pass this guidance to subagents working on browser tasks');
        expect(computerUsePrompt(dir, false, false)).toBe('');
        expect(computerUsePrompt(undefined, true, false)).toBe('');
    });
});
