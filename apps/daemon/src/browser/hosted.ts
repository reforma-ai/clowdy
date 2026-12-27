import { type ChildProcess, spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
    HOSTED_BROWSER_AUTO_SIZE,
    HOSTED_BROWSER_NOT_INSTALLED,
    MAX_HOSTED_BROWSER_JPEG_LENGTH,
} from '@clowdy/protocol';
import { CLEAR_EMULATION, emulationCommands } from '@clowdy/protocol/browserEmulation';

import { CommandError, conflict, unavailable } from '../errors';
import { prepareBrowserLaunch } from './launch-profile';

import type { HostedBrowserReply, HostedBrowserRequest } from '@clowdy/protocol';
import type { BrowserViewport } from '@clowdy/protocol/browserDevices';
import type { ActorContext } from '../actor';

const { width: WIDTH, height: HEIGHT } = HOSTED_BROWSER_AUTO_SIZE;
const MAX_SESSIONS = 3;
const IDLE_MS = 60_000;
const COMMAND_MS = 4_000;
const MAX_PIPE_MESSAGE = 2 * 1024 * 1024;
const STDERR_DRAIN_MS = 100;
const CHROMIUM_ROOT_REFUSAL = 'Running as root without --no-sandbox is not supported';

interface Pending {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

class BrowserProtocolError extends CommandError {
    constructor(readonly protocolMessage: unknown) {
        super('unavailable', 'The browser couldn’t complete the action');
    }
}

/** Chromium's debugging pipe reads fd 3, writes fd 4, and separates JSON messages with NUL. */
class DebugPipe {
    #pending = new Map<number, Pending>();
    #sequence = 0;
    #unread = Buffer.alloc(0);
    #closed?: Promise<void>;
    #groupSignaled = false;
    readonly #input: Writable;
    readonly #output: Readable;
    readonly #exited: Promise<void>;

    constructor(
        private readonly child: ChildProcess,
        private readonly disposeProfile: () => Promise<void>,
        private readonly signal: AbortSignal,
        private readonly onClose: () => void
    ) {
        this.#exited = new Promise(resolve => child.once('close', () => resolve()));
        child.once('exit', this.#abort);
        child.on('error', this.#abort);
        const [, , , input, output] = child.stdio;
        if (!(input instanceof Writable) || !(output instanceof Readable)) {
            this.#abort();
            throw unavailable('Couldn’t open the browser control pipe');
        }
        this.#input = input;
        this.#output = output;
        input.on('error', this.#abort);
        output.on('error', this.#abort);
        output.on('end', this.#abort);
        output.on('data', (data: Buffer) => this.#receive(data));
        signal.addEventListener('abort', this.#abort, { once: true });
        if (signal.aborted) this.#abort();
    }

    #abort = () => void this.close().catch(() => undefined);

    #receive(data: Buffer): void {
        if (this.#closed) return;
        this.#unread = Buffer.concat([this.#unread, data]);
        if (this.#unread.length > MAX_PIPE_MESSAGE) return this.#abort();
        for (let separator = this.#unread.indexOf(0); separator !== -1; separator = this.#unread.indexOf(0)) {
            try {
                const reply = JSON.parse(this.#unread.toString('utf8', 0, separator));
                this.#unread = this.#unread.subarray(separator + 1);
                const pending = this.#pending.get(reply.id);
                if (!pending) continue;
                clearTimeout(pending.timer);
                this.#pending.delete(reply.id);
                if (reply.error) pending.reject(new BrowserProtocolError(reply.error.message));
                else pending.resolve(reply.result ?? {});
            } catch {
                return this.#abort();
            }
        }
    }

    send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
        if (this.#closed) return Promise.reject(unavailable('The device browser closed'));
        const id = ++this.#sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(this.#abort, COMMAND_MS).unref();
            this.#pending.set(id, { resolve, reject, timer });
            this.#input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
    }

    close(): Promise<void> {
        this.#stopGroup();
        return (this.#closed ??= Promise.resolve().then(async () => {
            this.signal.removeEventListener('abort', this.#abort);
            for (const pending of this.#pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(unavailable('The device browser stopped responding'));
            }
            this.#pending.clear();
            this.#input?.destroy();
            this.#output?.destroy();
            // Preserve the startup refusal, even if a helper inherited stderr and outlives the browser.
            const stderrDeadline = setTimeout(() => this.child.stderr?.destroy(), STDERR_DRAIN_MS).unref();
            try {
                await this.#exited;
                await this.disposeProfile();
            } finally {
                clearTimeout(stderrDeadline);
                this.onClose();
            }
        }));
    }

    #stopGroup(): void {
        const { pid } = this.child;
        if (!pid || this.#groupSignaled) return;
        this.#groupSignaled = true;
        // The detached Chromium leader owns this group. Its workers can still be alive when the leader exits.
        try {
            process.kill(-pid, 'SIGKILL');
        } catch {
            if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
        }
    }
}

interface NavigationHistory {
    currentIndex: number;
    entries: { id: number; url: string }[];
}

interface VisualViewport {
    pageX: number;
    pageY: number;
    clientWidth: number;
    clientHeight: number;
    scale: number;
}

function isWebPage(url: string): boolean {
    const parsed = URL.parse(url);
    return (
        !!parsed &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
    );
}

class HostedTab {
    #viewport: BrowserViewport | null = null;
    #visible?: VisualViewport;

    constructor(
        private readonly pipe: DebugPipe,
        private readonly targetId: string,
        private readonly sessionId: string,
        private readonly chromeMajor: string
    ) {}

    close(): Promise<void> {
        return this.pipe.close();
    }

    async navigate(url: string): Promise<void> {
        const result = await this.pipe.send('Page.navigate', { url }, this.sessionId);
        if (result.errorText || result.isDownload) throw unavailable('The device browser couldn’t open this page');
    }

    async #page(method: string, params: object = {}): Promise<Record<string, unknown>> {
        const deadline = Date.now() + COMMAND_MS;
        for (;;) {
            try {
                return await this.pipe.send(method, params, this.sessionId);
            } catch (error) {
                if (
                    !(error instanceof BrowserProtocolError) ||
                    error.protocolMessage !== 'Not attached to an active page' ||
                    Date.now() >= deadline
                )
                    throw error;
                // Chromium briefly rejects commands while a navigation replaces its renderer.
                await new Promise(resolve => setTimeout(resolve, 25));
            }
        }
    }

    async history(): Promise<{ back?: number; forward?: number }> {
        const { currentIndex, entries } = (await this.#page(
            'Page.getNavigationHistory'
        )) as unknown as NavigationHistory;
        return {
            back: entries.slice(0, currentIndex).findLast(entry => isWebPage(entry.url))?.id,
            forward: entries.slice(currentIndex + 1).find(entry => isWebPage(entry.url))?.id,
        };
    }

    async traverse(action: 'back' | 'forward'): Promise<void> {
        const entryId = (await this.history())[action];
        if (entryId !== undefined) await this.#page('Page.navigateToHistoryEntry', { entryId });
    }

    async reload(): Promise<void> {
        await this.#page('Page.reload');
    }

    async viewport(viewport: BrowserViewport | null): Promise<void> {
        // Auto has an explicit content size: headless window dimensions include browser chrome.
        const commands = viewport
            ? emulationCommands(viewport, 1, this.chromeMajor)
            : [
                  ...CLEAR_EMULATION,
                  ...emulationCommands(
                      { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false },
                      1,
                      this.chromeMajor
                  ),
              ];
        for (const { method, params } of commands) await this.pipe.send(method, params, this.sessionId);
        this.#viewport = viewport;
        this.#visible = undefined;
    }

    async visible(): Promise<VisualViewport> {
        const { cssVisualViewport } = await this.pipe.send('Page.getLayoutMetrics', {}, this.sessionId);
        return cssVisualViewport as VisualViewport;
    }

    async input(request: Extract<HostedBrowserRequest, { action: 'click' | 'scroll' }>): Promise<void> {
        // Input is relative to the visual viewport in CSS pixels, never JPEG pixels or device pixels.
        const visible = this.#visible ?? (await this.visible());
        const x = Math.min(visible.clientWidth - 1, request.x * visible.clientWidth);
        const y = Math.min(visible.clientHeight - 1, request.y * visible.clientHeight);
        if (request.action === 'scroll') {
            await this.pipe.send(
                'Input.dispatchMouseEvent',
                { type: 'mouseWheel', x, y, deltaX: 0, deltaY: request.deltaY },
                this.sessionId
            );
            return;
        }
        const mouse = { x, y, button: 'left', clickCount: 1 };
        await this.pipe.send(
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', buttons: 1, ...mouse },
            this.sessionId
        );
        await this.pipe.send(
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', buttons: 0, ...mouse },
            this.sessionId
        );
    }

    async frame(): Promise<HostedBrowserReply> {
        try {
            return await this.#frame();
        } catch (error) {
            // Any page command can encounter the old renderer during a top-level navigation.
            if (error instanceof BrowserProtocolError && error.protocolMessage === 'Not attached to an active page')
                return {};
            throw error;
        }
    }

    async #frame(): Promise<HostedBrowserReply> {
        const { targetInfo } = (await this.pipe.send('Target.getTargetInfo', { targetId: this.targetId })) as {
            targetInfo?: { url?: string };
        };
        const url = targetInfo?.url;
        // The standard blank page can be reached by a link and must retain a usable Back control.
        if (typeof url !== 'string' || url.length > 2048 || (url !== 'about:blank' && !isWebPage(url))) return {};
        const history = await this.history();
        const visible = await this.visible();
        const ratio = this.#viewport?.deviceScaleFactor || 1;
        // Keep the encoded surface within Auto's pixel budget, including high-DPR devices.
        const scale = Math.min(1, WIDTH / visible.clientWidth, HEIGHT / visible.clientHeight) / ratio;
        const { data } = await this.pipe.send(
            'Page.captureScreenshot',
            {
                format: 'jpeg',
                quality: 65,
                captureBeyondViewport: false,
                clip: {
                    x: visible.pageX,
                    y: visible.pageY,
                    width: visible.clientWidth,
                    height: visible.clientHeight,
                    scale,
                },
            },
            this.sessionId
        );
        if (typeof data !== 'string' || data.length > MAX_HOSTED_BROWSER_JPEG_LENGTH) {
            throw unavailable('The browser frame is too large');
        }
        this.#visible = visible;
        return {
            frame: {
                jpeg: data,
                url,
                controls: {
                    canGoBack: history.back !== undefined,
                    canGoForward: history.forward !== undefined,
                    viewport: this.#viewport,
                },
            },
        };
    }
}

async function launch(
    executable: string,
    useSystemUser: boolean,
    signal: AbortSignal,
    onClose: () => void
): Promise<HostedTab> {
    const { program, prefix, profile, dispose } = await prepareBrowserLaunch(executable, useSystemUser, signal);
    let pipe: DebugPipe | undefined;
    let rootRefused = false;
    try {
        signal.throwIfAborted();
        const child = spawn(
            program,
            [
                ...prefix,
                '--headless',
                '--remote-debugging-pipe',
                `--user-data-dir=${profile}`,
                `--window-size=${WIDTH},${HEIGHT}`,
                '--no-first-run',
                '--disable-background-networking',
                'about:blank',
            ],
            {
                cwd: profile,
                detached: true,
                env: { HOME: profile, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
                stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
            }
        );
        // Recognize Chrome’s refusal without retaining or forwarding its stderr. An explicit launcher can drop privileges.
        let stderrTail = '';
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
            if (rootRefused) return;
            const output = stderrTail + chunk;
            rootRefused = output.includes(CHROMIUM_ROOT_REFUSAL);
            stderrTail = output.slice(1 - CHROMIUM_ROOT_REFUSAL.length);
        });
        pipe = new DebugPipe(child, dispose, signal, onClose);
        const { targetInfos } = (await pipe.send('Target.getTargets')) as {
            targetInfos?: { targetId: string; type: string; url: string }[];
        };
        const targetId = targetInfos?.find(target => target.type === 'page' && target.url === 'about:blank')?.targetId;
        if (typeof targetId !== 'string') throw unavailable('The device browser didn’t create a page');
        const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
        if (typeof sessionId !== 'string') throw unavailable('The device browser didn’t open a page');
        await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' });
        const { product } = await pipe.send('Browser.getVersion');
        const chromeMajor = typeof product === 'string' ? /\/(\d+)/.exec(product)?.[1] : undefined;
        const tab = new HostedTab(pipe, targetId, sessionId, chromeMajor ?? '120');
        await tab.viewport(null);
        return tab;
    } catch {
        if (pipe) await pipe.close();
        else await dispose();
        if (rootRefused) {
            throw unavailable('Run the Clowdy daemon as a non-root user to open Chromium', {
                reason: 'browser_running_as_root',
            });
        }
        throw unavailable('Couldn’t start Chromium with its sandbox on this device');
    }
}

interface Preview {
    tab: Promise<HostedTab>;
    lifetime: AbortController;
    idle?: ReturnType<typeof setTimeout>;
    busy: boolean;
}

export class HostedBrowser {
    readonly #sessions = new Map<string, Preview>();
    readonly #retiring = new Set<Promise<void>>();
    #stopped = false;

    constructor(
        private readonly executable?: string | ((signal: AbortSignal) => Promise<string | undefined>),
        private readonly options: { useSystemUser?: boolean } = {}
    ) {}

    async request(
        actor: ActorContext,
        projectId: string,
        request: HostedBrowserRequest,
        signal: AbortSignal
    ): Promise<HostedBrowserReply> {
        const { workerScope, backendId, userId } = actor;
        const key = JSON.stringify([
            workerScope?.backendId,
            workerScope?.machineId,
            backendId,
            userId,
            projectId,
            request.sessionId,
        ]);
        let preview = this.#sessions.get(key);
        if (request.action === 'close') {
            if (preview) await this.#retire(key, preview);
            return {};
        }
        signal.throwIfAborted();
        if (this.#stopped || process.platform !== 'linux') {
            throw unavailable('Browser preview is unavailable on this device');
        }
        if (!preview) {
            if (request.action !== 'open') throw unavailable('The browser preview has closed');
            if (this.#sessions.size + this.#retiring.size >= MAX_SESSIONS)
                throw unavailable('Too many browser previews are open');
            const lifetime = new AbortController();
            // Reserve the session before discovery yields: close and competing opens see the same lifetime.
            const fresh: Preview = {
                busy: false,
                lifetime,
                tab: Promise.resolve().then(async () => {
                    const executable =
                        typeof this.executable === 'function'
                            ? await this.executable(lifetime.signal)
                            : this.executable;
                    lifetime.signal.throwIfAborted();
                    signal.throwIfAborted();
                    if (this.#stopped) throw unavailable('Browser preview is unavailable on this device');
                    if (!executable || !isAbsolute(executable)) {
                        throw unavailable('Chrome or Chromium is not installed on this device', {
                            reason: HOSTED_BROWSER_NOT_INSTALLED,
                        });
                    }
                    return launch(executable, this.options.useSystemUser === true, lifetime.signal, () => {
                        if (this.#sessions.get(key) !== fresh) return;
                        this.#sessions.delete(key);
                        clearTimeout(fresh.idle);
                    });
                }),
            };
            this.#sessions.set(key, fresh);
            preview = fresh;
        }
        if (preview.busy) throw conflict('The browser preview is handling another action');
        preview.busy = true;
        clearTimeout(preview.idle);
        const active = preview;
        const abort = () => void this.#retire(key, active);
        if (request.action === 'open') signal.addEventListener('abort', abort, { once: true });
        try {
            const tab = await active.tab;
            active.lifetime.signal.throwIfAborted();
            if (request.action === 'open') await tab.navigate(request.url);
            if (request.action === 'back' || request.action === 'forward') await tab.traverse(request.action);
            if (request.action === 'reload') await tab.reload();
            if (request.action === 'viewport') await tab.viewport(request.viewport);
            if (request.action === 'click' || request.action === 'scroll') await tab.input(request);
            return await tab.frame();
        } catch (error) {
            const interrupted = active.lifetime.signal.aborted;
            await this.#retire(key, active);
            if (interrupted) throw unavailable('The browser preview has closed');
            throw error;
        } finally {
            signal.removeEventListener('abort', abort);
            active.busy = false;
            if (this.#sessions.get(key) === active) active.idle = setTimeout(abort, IDLE_MS).unref();
        }
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        await this.closeAll();
    }

    async closeAll(): Promise<void> {
        for (const [key, preview] of this.#sessions) void this.#retire(key, preview);
        await Promise.all(this.#retiring);
    }

    #retire(key: string, preview: Preview): Promise<void> {
        if (this.#sessions.get(key) !== preview) return Promise.resolve();
        this.#sessions.delete(key);
        clearTimeout(preview.idle);
        preview.lifetime.abort();
        const done = preview.tab.then(tab => tab.close()).catch(() => undefined);
        this.#retiring.add(done);
        void done.then(() => this.#retiring.delete(done));
        return done;
    }
}
