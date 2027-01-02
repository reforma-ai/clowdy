/**
 * Opens the built demo in Chromium the way the site does, in its frame, shows every chat of the scenario and every state of the page's story, opens Settings
 * and the side panel's tabs, sends a message, and starts it on a phone and in Spanish. Fails on
 * an error in the console, a request that leaves the page, a chat that stays empty, or a page that loses its place or its focus to the frame.
 *
 *     bun run build && bun run check
 *
 * It uses the installed Chrome, or the program in `CLOWDY_CHROMIUM`.
 */

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium, type Page } from 'playwright-core';

import { STORY } from '../src/site/story.ts';

import type { DemoChat } from '../src/embed/messages.ts';

type DemoElement = HTMLElement & { chats: DemoChat[]; show: (chat: string) => void };

const DIST = resolve(import.meta.dirname, '../dist');
const TYPES: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.woff2': 'font/woff2',
};
/** The site keeps the demo in a folder, so its addresses have to work below one. */
const FOLDER = '/some/folder/';
const PAGES = 4;
/** Widgets and mockups start in frames of their own, and their errors come after the chat is on show. */
const SETTLE_MS = 900;

const problems = new Set<string>();

const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = resolve(DIST, path.slice(FOLDER.length) || 'index.html');

    try {
        if (!path.startsWith(FOLDER) || !file.startsWith(DIST + sep)) throw new Error('Not found');

        const body = await readFile(file);

        response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
        response.writeHead(404).end();
    }
});

await new Promise<void>(done => server.listen(0, '127.0.0.1', done));

const address = server.address();
if (address === null || typeof address === 'string') throw new Error('The server has no port');

const origin = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch(
    process.env.CLOWDY_CHROMIUM ? { executablePath: process.env.CLOWDY_CHROMIUM } : { channel: 'chrome' }
);

async function openPage(): Promise<{ page: Page; chats: DemoChat[] }> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    page.on('console', message => {
        if (message.type() === 'error') problems.add(`Console: ${message.text().slice(0, 300)}`);
    });
    page.on('pageerror', error => problems.add(`Error: ${error.message.slice(0, 300)}`));
    page.on('response', response => {
        if (response.status() >= 400) problems.add(`${response.status()} ${response.url()}`);
    });
    page.on('request', request => {
        const url = request.url();

        if (!url.startsWith(origin) && !/^(data|blob|about):/.test(url)) problems.add(`Left the page: ${url}`);
    });
    await page.goto(`${origin}${FOLDER}`);

    const chats = await page.evaluate(async () => {
        const demo = document.querySelector<DemoElement>('clowdy-demo')!;

        if (!demo.chats?.length) await new Promise(done => demo.addEventListener('ready', done, { once: true }));

        return demo.chats;
    });

    return { page, chats };
}

async function checkChat(page: Page, { id, title }: DemoChat): Promise<void> {
    const chat = page.frameLocator('clowdy-demo iframe').locator('[data-testid="main"]');

    await page.evaluate(shown => document.querySelector<DemoElement>('clowdy-demo')!.show(shown), id);

    try {
        await chat.locator('header[data-conversation-header]').filter({ hasText: title }).waitFor({ timeout: 8000 });
        await page.waitForTimeout(SETTLE_MS);

        // The stream alone: the message box has words of its own.
        const text = await chat.locator('[data-swipe-root]').innerText();

        if (text.length < 60) problems.add(`${title}: the chat is empty`);
        // An SVG of the scenario that is gone or broken.
        if (/unavailable|couldn.t (load|read|open)/i.test(text)) problems.add(`${title}: something is unavailable`);
    } catch {
        problems.add(`${title}: the chat is not on show`);
    }
}

const first = await openPage();
const queue = [...first.chats];

console.log(`${queue.length} chats`);

async function visit({ page }: { page: Page }): Promise<void> {
    for (let chat = queue.shift(); chat !== undefined; chat = queue.shift()) await checkChat(page, chat);

    const { top, focus } = await page.evaluate(() => ({ top: scrollY, focus: document.activeElement?.tagName }));

    if (top !== 0) problems.add(`The page scrolled to ${top} by itself`);
    if (focus !== 'BODY') problems.add(`The focus went to ${focus}`);
}

/** A visitor who has been inside: the panel's tabs and Settings open, and then a button of the site keeps its focus while the demo shows another chat. */
async function lookAround(): Promise<void> {
    const { page } = await openPage();
    const demo = page.frameLocator('clowdy-demo iframe');

    for (const name of ['Files', 'Changes', 'Terminal', 'Tasks', 'Browser', 'Settings'])
        try {
            await demo
                .getByRole('button', { name: new RegExp(`^${name}`) })
                .last()
                // The other pages of this check start at the same time.
                .click({ timeout: 20_000 });
            await page.waitForTimeout(SETTLE_MS);
        } catch {
            problems.add(`${name} does not open`);
        }

    await page.keyboard.press('Escape');

    const button = page.locator('[data-section="decisions"] summary');

    await button.click();
    await page.waitForTimeout(SETTLE_MS * 2);
    if (!(await button.evaluate(element => element === document.activeElement)))
        problems.add('The demo took the focus from a button of the site');
}

/** Every state that the texts of the page talk about, by its own button. */
async function readStory(): Promise<void> {
    const { page, chats } = await openPage();
    const demo = page.frameLocator('clowdy-demo iframe');

    for (const { id, name, beats } of STORY) {
        await page.locator(`[data-section="${id}"] summary`).click();

        for (const { label, scene } of beats) {
            if (!scene) continue;

            const title = chats.find(chat => chat.id === scene.chat)?.title;
            const settings = demo.getByRole('dialog').first();
            const panel = demo
                .locator(scene.panel ? `section[data-tab="${scene.panel}"]` : 'section[data-tab]')
                .first();

            await page.getByRole('button', { name: label, exact: true }).click();

            try {
                if (!title) throw new Error('No such chat');
                if (scene.settings) await settings.waitFor({ timeout: 8000 });
                else
                    await demo
                        .locator('header[data-conversation-header]')
                        .filter({ hasText: title })
                        .waitFor({ timeout: 8000 });
                await panel.waitFor({ timeout: 8000 });
                await page.waitForTimeout(SETTLE_MS);
                // What belongs to the state before, or closes again by itself.
                if ((await settings.isVisible()) !== Boolean(scene.settings)) throw new Error('Settings');
                if (!(await panel.isVisible())) throw new Error('Side panel');
                if (process.env.CLOWDY_DEMO_SHOTS)
                    await page.screenshot({
                        path: `${process.env.CLOWDY_DEMO_SHOTS}/${id}-${beats.findIndex(beat => beat.label === label)}.png`,
                    });
            } catch {
                problems.add(`${name}, ${label}: the state is not on show`);
            }
        }
    }
}

/** A button of the site works before the demo has loaded. */
async function askEarly(): Promise<void> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    await page.goto(`${origin}${FOLDER}`, { waitUntil: 'commit' });
    // The page has to hear the click: its script runs right after the element's.
    await page.waitForFunction(() => customElements.get('clowdy-demo') !== undefined);
    await page.locator('[data-section="shipping"] summary').click();
    await page
        .frameLocator('clowdy-demo iframe')
        .locator('header[data-conversation-header]')
        .filter({ hasText: 'Sign in with SSO' })
        .waitFor({ timeout: 15_000 })
        .catch(() => problems.add('A chat that was asked for while the demo loaded is not on show'));
}

/** On a phone nothing of the app is loaded before a tap, and then it all is. */
async function tapOnPhone(): Promise<void> {
    const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        screen: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
    });
    const page = await context.newPage();
    const loaded: string[] = [];

    page.on('request', request => loaded.push(new URL(request.url()).pathname));
    await page.goto(`${origin}${FOLDER}`);
    await page.waitForTimeout(SETTLE_MS * 2);
    if (loaded.some(path => path.endsWith('app.html'))) problems.add('A phone loads the app before a tap');

    await page.getByRole('button', { name: 'Try the demo' }).tap();
    await page
        .frameLocator('clowdy-demo iframe')
        .getByText('Both parts are in and fit together')
        .waitFor({ timeout: 15_000 })
        .catch(() => problems.add('A tap on a phone does not open the demo'));
}

/** Another language is in a file of its own, for a page in that language and for a visitor who changes it. */
async function readInSpanish(): Promise<void> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    await page.goto(`${origin}${FOLDER}app.html?lang=es`);
    await page
        .getByRole('button', { name: 'Nuevo chat' })
        .first()
        .waitFor({ timeout: 15_000 })
        .catch(() => problems.add('The demo is not in Spanish with lang=es'));
}

/** The visitor's own message gets a turn, and its change is there to commit. */
async function writeMessage(): Promise<void> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    page.on('pageerror', error => problems.add(`Error: ${error.message.slice(0, 300)}`));
    await page.goto(`${origin}${FOLDER}app.html?chat=cht_views`);

    const box = page.locator('[data-testid="main"] [contenteditable="true"]').last();

    await box.click();
    await page.keyboard.type('Sort the saved views by name');
    await page.keyboard.press('Enter');
    await page
        .getByText('no model read your message')
        .first()
        .waitFor({ timeout: 30_000 })
        .catch(() => problems.add('A message of the visitor has no answer'));
    await page
        .getByRole('button', { name: /^Changes/ })
        .last()
        .click();
    await page
        .getByText('request.md')
        .last()
        .waitFor({ timeout: 8000 })
        .catch(() => problems.add('The change of the answer is not in Changes'));
}

const around = Promise.all([lookAround(), readStory(), askEarly(), tapOnPhone(), readInSpanish(), writeMessage()]);

await Promise.all([first, ...(await Promise.all(Array.from({ length: PAGES - 1 }, openPage)))].map(visit));
await around;
await browser.close();
server.close();

for (const problem of problems) console.error(problem);

console.log(problems.size === 0 ? 'Every chat is on show' : `${problems.size} problems`);
process.exitCode = problems.size === 0 ? 0 : 1;
