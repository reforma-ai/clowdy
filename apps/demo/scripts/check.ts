/**
 * Opens the built demo in Chromium the way the site does, in its frame, and shows every chat of the scenario. Fails on an error in the console, a
 * request that leaves the page, a chat that stays empty, or a page that loses its place or its focus to the frame.
 *
 *     bun run build && bun run check
 *
 * It uses the installed Chrome, or the program in `CLOWDY_CHROMIUM`.
 */

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium, type Page } from 'playwright-core';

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

        const text = await chat.innerText();

        if (text.length < title.length + 80) problems.add(`${title}: the chat is empty`);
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

await Promise.all([first, ...(await Promise.all(Array.from({ length: PAGES - 1 }, openPage)))].map(visit));
await browser.close();
server.close();

for (const problem of problems) console.error(problem);

console.log(problems.size === 0 ? 'Every chat is on show' : `${problems.size} problems`);
process.exitCode = problems.size === 0 ? 0 : 1;
