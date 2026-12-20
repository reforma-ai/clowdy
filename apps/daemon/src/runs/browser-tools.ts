import { BROWSER_DISABLED_MESSAGE, BROWSER_ERROR } from '@clowdy/protocol';
import { z } from 'zod';

import { BrowserRepl, BrowserReplError } from '../browser/repl';
import { withResultImages } from '../engine/tool-result';
import { beginBrowserCall, finishBrowserCall } from './browser-history';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { BrowserBroker } from '../browser/broker';
import type { ToolDefinition } from '../engine/types';
import type { Store } from '../store';
import type { RunService } from './service';

/** The address of a site a call opened, as a plain http or https link the chat can offer to open; anything else gets no card. */
function openedSiteUrl(value: string | undefined): string | undefined {
    const url = value ? URL.parse(value) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return;
    return url.href;
}

export function browserTools(
    broker: BrowserBroker,
    run: Run,
    runs?: RunService,
    store?: Store,
    computerSkillAvailable = false,
    /** The switch of Settings → Browser, read at every call: a chat keeps its tools while the user changes it. */
    browserEnabled: () => boolean = () => true
): ToolDefinition[] {
    if (!run.chatId) return [];
    const repl = new BrowserRepl(
        broker,
        { runId: run.id, chatId: run.chatId },
        runs ? (origin, signal) => runs.approveSite(run, origin, signal) : undefined,
        undefined,
        undefined,
        browserEnabled
    );
    const schema = z.object({
        title: z.string().trim().min(1).max(120),
        code: z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 32 * 1024, 'Script exceeds 32 KiB'),
    });
    const execute =
        (cli: boolean) =>
        async ({ code, title }: z.infer<typeof schema>, signal: AbortSignal) => {
            if (!cli && !browserEnabled()) throw new Error(BROWSER_DISABLED_MESSAGE);
            const started =
                store && beginBrowserCall(store, run.id, title, cli ? code : undefined, cli ? 'computer' : undefined);
            try {
                const result = await repl.execute(code, signal, title, cli, computerSkillAvailable);
                if (signal.aborted) throw new Error('Browser call was cancelled');
                const outgoing = result.images?.length
                    ? withResultImages(new String(result.text), result.images)
                    : result.text;
                if (store && started) {
                    const navigationUrl = openedSiteUrl(result.navigation?.url);
                    const screenshot = result.uiImage ?? result.images?.at(-1);
                    finishBrowserCall(store, started, {
                        state: 'done',
                        ...(cli && { surface: result.usedBrowser ? 'browser' : 'computer' }),
                        ...(cli && { output: result.display }),
                        ...(screenshot && { screenshot }),
                        ...(navigationUrl && {
                            navigationUrl,
                            pageTitle: result.navigation?.title,
                            tabId: result.navigation?.tabId,
                        }),
                        operations: result.operations,
                    });
                }
                return outgoing;
            } catch (error) {
                const message = error instanceof Error ? error.message : '';
                const replError = error instanceof BrowserReplError ? error : undefined;
                const reason = signal.aborted
                    ? 'cancelled'
                    : message.startsWith('Site access was denied')
                      ? 'denied'
                      : message === 'Browser call timed out'
                        ? 'timed_out'
                        : message === BROWSER_ERROR.paused
                          ? 'paused'
                          : 'failed';
                if (store && started)
                    finishBrowserCall(store, started, {
                        state: 'error',
                        reason,
                        ...(cli && { surface: replError?.usedBrowser ? 'browser' : 'computer' }),
                        ...(replError?.operations.length && { operations: replError.operations }),
                    });
                throw error;
            }
        };
    const browserOn = browserEnabled();
    return [
        ...(browserOn
            ? [
                  defineTool(
                      'browser',
                      computerSkillAvailable
                          ? 'Control the embedded browser with JavaScript. Read clowdy:computer-use for the browser guide. tab.setViewport({width, height, mobile?, deviceScaleFactor?}) draws the page at a device size, tab.resetViewport() ends it. Use a short title in the user’s language.'
                          : 'Control the embedded browser with JavaScript. Start with await tab.attachSelected() for the selected browser tab or await tab.goto("https://example.com/") to open a URL. The first script run includes a guide. tab.setViewport({width, height, mobile?, deviceScaleFactor?}) draws the page at a device size, tab.resetViewport() ends it. Use a short title in the user’s language.',
                      schema,
                      execute(false)
                  ),
              ]
            : []),
        defineTool(
            'computer_js',
            browserOn
                ? computerSkillAvailable
                    ? 'Control the embedded browser and local macOS apps with persistent JavaScript. Use clowdy:computer-use for the guide; desktop availability and site approvals apply. Use a short title in the user’s language.'
                    : 'Control macOS apps and the embedded browser with JavaScript. Bindings persist in this chat until 30 minutes idle; a failed call keeps them and a top-level let or const can be declared again. A final expression or a return at the end gives the result. Use cua.listApps(), let app = await cua.getApp("Finder"), then await app.getAXState() or app.getScreenshot(), app.click(index or [x,y]), app.typeText(text, index?), app.pressKey(key), and app.scroll(target, direction, distance?; 1 to 100, or {pixels: n} with coordinates). Coordinates refer to the latest screenshot of the selected window. Event-based input requires the target window to be frontmost; verify unconfirmed input. Open an installed app with cua.launchApp(name) and bring a running one forward with app.activate(); activating can switch the user’s desktop, and the user’s app policy can refuse either. Use cua.getBrowser(), cua.listTabs(), cua.getTab() or cua.createBrowserTab() for the embedded browser; its usual site approvals apply. A browser tab also has setViewport({width, height, mobile?, deviceScaleFactor?}), resetViewport() and getViewport(). Unsupported methods and options report an error. Use a short title in the user’s language.'
                : `Control local macOS apps with persistent JavaScript. The built-in browser is turned off in Settings, so the browser part of cua (getBrowser, listTabs, getTab, createBrowserTab) refuses with "${BROWSER_DISABLED_MESSAGE}". ${
                      computerSkillAvailable
                          ? 'Use clowdy:computer-use for the guide to apps. '
                          : 'Bindings persist in this chat until 30 minutes idle; a failed call keeps them and a top-level let or const can be declared again. A final expression or a return at the end gives the result. Use cua.listApps(), let app = await cua.getApp("Finder"), then await app.getAXState() or app.getScreenshot(), app.click(index or [x,y]), app.typeText(text, index?), app.pressKey(key), and app.scroll(target, direction, distance?; 1 to 100, or {pixels: n} with coordinates). Coordinates refer to the latest screenshot of the selected window. Event-based input requires the target window to be frontmost; verify unconfirmed input. Open an installed app with cua.launchApp(name) and bring a running one forward with app.activate(); activating can switch the user’s desktop, and the user’s app policy can refuse either. Unsupported methods and options report an error. '
                  }Use a short title in the user’s language.`,
            schema,
            execute(true),
            { cli: {} }
        ),
    ];
}

export function computerCleanupTool(): ToolDefinition {
    return defineTool(
        'computer_cleanup',
        'Remove a computer screenshot file in the agent environment after reading it',
        z.object({ path: z.string().min(1) }),
        () => {
            throw new Error('Run this command from the agent shell');
        },
        { cli: {} }
    );
}
