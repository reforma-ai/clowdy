import { BROWSER_ERROR, browserActionSchema, browserContextSchema } from '@clowdy/protocol';

import { cut } from '../runs/tool-kit';
import { BRIDGE_SOURCE } from '../sandbox/bridge';
import { createEngine, SANDBOX_LIMITS, SandboxRun } from '../sandbox/engine';

import type { BrowserAction, BrowserContext, BrowserImage } from '@clowdy/protocol';
import type { BrowserBroker, BrowserOwner } from './broker';

const MANUAL = `Browser JavaScript:
Each call runs in a fresh sandbox: variables do not persist. The controlled tab and its page state carry across calls in the run. Chain awaited actions within one call; return a value or use log(value) to see it. Action methods return text, including notices. A successful navigation or input normally gets an automatic accessibility diff if no later observation was made.

Start with await tab.goto('https://example.com/'). Alternatively, before controlling a tab, await tab.attachSelected() attaches the selected local file page in this space; it does not allow arbitrary file navigation. Site access may require the user's approval.

Read, act, then read again to verify. await tab.getAXState({mode: 'interactive', full: true}) reads numbered accessibility refs. Both options are optional: mode is 'viewport' (default), 'full' or 'interactive'; subsequent reads are diffs unless full is true. Use current refs and read again after page changes or a stale-ref error. Batch predictable actions, but observe between steps when the next action depends on the page. For example:
  await tab.goto('https://example.com/'); return await tab.getAXState();
  await tab.click(2); return await tab.getAXState(); // use a ref from your own fresh read

Methods (all async; optional arguments marked ?):
  tab.find({role?, name?, text?, max?}) // returns matching lines
  tab.click(target, {count?, button?, modifiers?}?), tab.hover(target), tab.drag(from, to, {steps?}?)
  tab.typeText(refOrNull, text), tab.pressKey(refOrNull, key), tab.setValue(ref, value), tab.selectOption(ref, option)
  tab.scroll(target, direction, pages?), tab.back(), tab.forward(), tab.reload()
  tab.screenshot({clip?: {x,y,width,height}, fullPage?: boolean}?), tab.wait(ms), tab.logs({levels?, limit?}?)
  tab.dialog.accept(text?), tab.dialog.dismiss(), tab.requestUserTakeover(reason, message?)
Targets are ref numbers, {x,y}, or [x,y]; coordinates are viewport CSS pixels. Null for typeText or pressKey targets the focused element. Click buttons: left, middle, right; modifiers: alt, control, meta, shift. Scroll direction: up, down, left, right. Takeover reasons: authentication, captcha, user_requested, other. Wait accepts 0–10000 ms. Scripts are limited to 32 KiB, 200 actions and 45 seconds per call; text output is capped at 24000 characters. At most one requested screenshot per call is returned as an image; use it when visual detail helps. Do not combine screenshot clip and fullPage.

If an action fails, inspect the error and read the page again when available; reopening may be required. Respect a pause or denial. Ask the user before entering passwords, paying, or taking irreversible actions. For authentication or CAPTCHA, request user takeover and end the turn.`;

const RUNTIME = `(host) => {
'use strict';${BRIDGE_SOURCE}
const then = Promise.prototype.then;
const call = async (action) => parse(await host.action(toText(action, 'action')));
const target = value => typeof value === 'number' ? {ref:value} : Array.isArray(value) ? {x:value[0],y:value[1]} : value;
const tab = {
 attachSelected: () => call({type:'attachSelected'}),
 goto: url => call({type:'goto',url}),
 back: () => call({type:'navigate',history:'back'}), forward: () => call({type:'navigate',history:'forward'}), reload: () => call({type:'navigate',history:'reload'}),
 getAXState: (options={}) => call({...options,type:'observe'}), find: (options={}) => call({...options,type:'find'}),
 click: (value,options={}) => call({...options,type:'click',target:target(value)}), hover: value => call({type:'hover',target:target(value)}),
 drag: (from,to,options={}) => call({...options,type:'drag',from:target(from),to:target(to)}),
 typeText: (ref,text) => call({type:'type',ref,text}), pressKey: (ref,key) => call({type:'key',ref,key}),
 setValue: (ref,value) => call({type:'setValue',ref,value}), selectOption: (ref,option) => call({type:'select',ref,option}),
 scroll: (value,direction,pages) => call({type:'scroll',target:target(value),direction,pages}),
 screenshot: (options={}) => call({...options,type:'screenshot'}), wait: ms => call({type:'wait',ms}), logs: (options={}) => call({...options,type:'logs'}),
 dialog: {accept: text => call({type:'dialog',action:'accept',text}), dismiss: () => call({type:'dialog',action:'dismiss'})},
 requestUserTakeover: (reason,message) => call({type:'handoff',reason,message})
};
const log = value => host.log(typeof value === 'string' ? value : toText(value,'log'));
let selectedApp;
const native = (name, args={}) => call({type:'native',name,args});
const cua = {
 getTab: async () => tab,
 listApps: () => native('list_apps'),
 getApp: async app => ({
   getState: async (options={}) => { const value = await native('get_app_state',{...options,app}); selectedApp=app; return value; },
   click: element_id => { if(selectedApp!==app) throw new Error('Read this app before acting'); return native('click',{element_id}); },
   typeText: (element_id,text) => { if(selectedApp!==app) throw new Error('Read this app before acting'); return native('type_text',{element_id,text}); },
   pressKey: (element_id,key,modifiers=[]) => { if(selectedApp!==app) throw new Error('Read this app before acting'); return native('press_key',{element_id,key,modifiers}); },
   scroll: (direction,amount=5,element_id) => { if(selectedApp!==app) throw new Error('Read this app before acting'); return native('scroll',{direction,amount,...(element_id ? {element_id}: {})}); },
   screenshot: (options={}) => { if(selectedApp!==app) throw new Error('Read this app before capture'); if(Object.keys(options).some(key=>key!=='window')) throw new Error('Screenshot accepts only a window index'); return native('screenshot',{app,...(options.window === undefined ? {} : {window:options.window})}); }
 })
};
const refuse = name => defineProperty(globalThis,name,{get:()=>{throw new Error(name+' is unavailable')},set:()=>{throw new Error(name+' is unavailable')},configurable:false});
refuse('eval'); refuse('Function');
const construct = function(){throw new Error('Dynamic code is unavailable')};
for (const prototype of [getPrototypeOf(function(){}),getPrototypeOf(async function(){}),getPrototypeOf(function*(){}),getPrototypeOf(async function*(){})]) defineProperty(prototype,'constructor',{value:construct,writable:false,configurable:false});
freeze(Math); freeze(JSON); deepFreeze(tab);
for (const [name,value] of [['tab',tab],['cua',deepFreeze(cua)],['log',freeze(log)]]) defineProperty(globalThis,name,{get:()=>value,configurable:false});
return body => then.call(body(), value => toText(value,'result'));
}`;

interface ComputerSession {
    sandbox: Promise<SandboxRun>;
    localAttachment?: { url: string; generation: number };
    busy: boolean;
    idle?: ReturnType<typeof setTimeout>;
    closing?: boolean;
}

const sessions = new WeakMap<BrowserBroker, Map<string, ComputerSession>>();
const COMPUTER_IDLE_MS = 30 * 60 * 1000;
const COMPUTER_MAX_SESSIONS = 8;

function computerSession(
    broker: BrowserBroker,
    chatId: string,
    idleMs: number,
    maxSessions: number
): { entry: ComputerSession; release: () => void } {
    let chats = sessions.get(broker);
    if (!chats) {
        sessions.set(broker, (chats = new Map()));
        const table = chats;
        broker.onStop(() => {
            sessions.delete(broker);
            for (const entry of table.values()) {
                clearTimeout(entry.idle);
                entry.closing = true;
                void entry.sandbox.then(
                    sandbox => {
                        if (sandbox.disposed) return;
                        if (entry.busy) sandbox.stop(new Error('Computer daemon stopped'));
                        else sandbox.dispose();
                    },
                    () => {}
                );
            }
            table.clear();
        });
    }
    let entry = chats.get(chatId);
    if (entry?.busy) throw new Error('Computer call is already running');
    if (!entry) {
        if (chats.size >= maxSessions) {
            throw new Error('Too many computer sessions are active; try again after a session expires');
        }
        entry = {
            busy: false,
            sandbox: createEngine(SANDBOX_LIMITS.heapBytes).then(
                engine =>
                    new SandboxRun(engine, {
                        limits: SANDBOX_LIMITS,
                        wording: { subject: 'computer script', waitsFor: 'the computer', calls: 'computer action' },
                        persistent: true,
                    })
            ),
        };
        chats.set(chatId, entry);
    }
    entry.busy = true;
    clearTimeout(entry.idle);
    const current = entry;
    const table = chats;
    return {
        entry: current,
        release: () => {
            current.busy = false;
            void current.sandbox.then(
                sandbox => {
                    if (current.closing) {
                        if (!sandbox.disposed) sandbox.dispose();
                        return;
                    }
                    if (current.busy || table.get(chatId) !== current) return;
                    if (sandbox.disposed) {
                        if (table.get(chatId) === current) table.delete(chatId);
                        return;
                    }
                    current.idle = setTimeout(() => {
                        if (!current.busy && table.get(chatId) === current) {
                            table.delete(chatId);
                            sandbox.dispose();
                        }
                    }, idleMs);
                    current.idle.unref();
                },
                () => {
                    if (table.get(chatId) === current) table.delete(chatId);
                }
            );
        },
    };
}

function output(parts: string[], preserveLast = false): string {
    const text = parts.filter(Boolean).join('\n');
    const notice = '\n[Output truncated at 24000 characters]';
    if (text.length <= 24_000) return text;
    const tail = preserveLast ? parts.at(-1) : '';
    if (!tail) return cut(text, 24_000 - notice.length) + notice;
    const kept = cut(tail, 12_000);
    const prefix = parts.slice(0, -1).filter(Boolean).join('\n');
    return cut(prefix, 24_000 - notice.length - kept.length - 1) + notice + '\n' + kept;
}

export interface BrowserReplResult {
    text: string;
    image?: BrowserImage;
    uiImage?: BrowserImage;
}

/** Authorize every document whose content an action could expose, never an opaque or embedded file document. */
export async function approveBrowserContext(
    context: BrowserContext,
    authorize: (origin: string) => Promise<boolean>,
    selectedFileGeneration?: string
): Promise<boolean> {
    const parsed = browserContextSchema.safeParse(context);
    if (!parsed.success || !parsed.data.complete) return false;
    const { top, frames } = parsed.data;
    if (top.kind === 'opaque' || (top.kind === 'local-file' && top.generation !== selectedFileGeneration)) return false;
    if (frames.some(frame => frame.kind !== 'site')) return false;
    const sites = new Set<string>();
    if (top.kind === 'site') sites.add(top.origin);
    for (const frame of frames) if (frame.kind === 'site') sites.add(frame.origin);
    for (const origin of sites) if (!(await authorize(origin))) return false;
    return true;
}

/** Per-run state: the broker remains the authority for lease ownership. */
export class BrowserRepl {
    private leaseId?: string;
    private manual = false;
    private busy = false;
    private currentUrl?: string;
    private localAttachment?: { url: string; generation: number; leaseId: string };
    private currentGeneration?: number;
    private locationUnknown = false;
    constructor(
        private readonly broker: BrowserBroker,
        private readonly owner: BrowserOwner,
        private readonly approveSite: (origin: string, signal: AbortSignal) => Promise<boolean> = async () => false,
        private readonly computerIdleMs = COMPUTER_IDLE_MS,
        private readonly computerMaxSessions = COMPUTER_MAX_SESSIONS
    ) {}

    async execute(
        code: string,
        signal: AbortSignal,
        callTitle?: string,
        persistent = false
    ): Promise<BrowserReplResult> {
        if (Buffer.byteLength(code, 'utf8') > 32 * 1024) throw new Error('Browser script exceeds 32 KiB');
        if (signal.aborted) throw new Error('Browser call was cancelled');
        if (this.busy) throw new Error('Browser call is already running');
        this.busy = true;
        const started = Date.now();
        let session: ReturnType<typeof computerSession> | undefined;
        let sandbox: SandboxRun;
        try {
            session = persistent
                ? computerSession(this.broker, this.owner.chatId, this.computerIdleMs, this.computerMaxSessions)
                : undefined;
            sandbox = session
                ? await session.entry.sandbox
                : new SandboxRun(await createEngine(SANDBOX_LIMITS.heapBytes), {
                      limits: SANDBOX_LIMITS,
                      wording: { subject: 'browser script', waitsFor: 'the browser', calls: 'browser action' },
                  });
        } catch (error) {
            session?.release();
            this.busy = false;
            throw error;
        }
        if (session?.entry.closing) {
            if (!sandbox.disposed) sandbox.dispose();
            session.release();
            this.busy = false;
            throw new Error('Computer daemon stopped');
        }
        if (signal.aborted) {
            if (!session) sandbox.dispose();
            session?.release();
            this.busy = false;
            throw new Error('Browser call was cancelled');
        }
        let count = 0;
        let acted = false;
        let observed = false;
        let handedOff = false;
        let handoffText = '';
        let timedOut = false;
        let leaseStop: string | undefined;
        const manual = this.manual
            ? ''
            : persistent
              ? `Computer JavaScript on macOS:
Use await cua.listApps() to discover applications, then let app = await cua.getApp('Finder') and await app.getState(). With element IDs from that state use app.click(id), app.typeText(id, text), app.pressKey(id, key, modifiers), or app.scroll(direction, amount, id). Capture an observed window with app.screenshot({window: 0}). Read again after a stale-reference error. Event-based input requires the target window to be frontmost; verify unconfirmed input before retrying.

The embedded browser facade is available as await cua.getTab() and uses the same site approvals as the browser tool.

${MANUAL.replace(
    'Each call runs in a fresh sandbox: variables do not persist.',
    'Bindings persist across calls in this chat until 30 minutes idle or a failed call resets the context.'
)
    .replaceAll('return await ', 'await ')
    .replace('return a value or use log(value)', 'leave a final expression or use log(value)')
    .replace(
        ' A successful navigation or input normally gets an automatic accessibility diff if no later observation was made.',
        ''
    )}`
              : MANUAL;
        this.manual = true;
        let image: BrowserImage | undefined;
        let uiImage: BrowserImage | undefined;
        let logs = '';
        let refused = false;
        let refusal = 'Site access was denied';
        const allowed = new Set<string>();
        const approve = async (value: string, actionSignal: AbortSignal, generation?: number) => {
            let url: URL;
            try {
                url = new URL(value);
            } catch {
                refused = true;
                throw new Error('Site access was denied');
            }
            if (
                url.protocol === 'file:' &&
                this.localAttachment?.url === value &&
                this.localAttachment.generation === generation &&
                this.localAttachment.leaseId === this.leaseId
            )
                return;
            if (url.protocol !== 'http:' && url.protocol !== 'https:') {
                refused = true;
                throw new Error('Site access was denied');
            }
            if (allowed.has(url.origin)) return;
            let accepted = false;
            try {
                accepted = await this.approveSite(url.origin, actionSignal);
            } catch {
                /* Refuse when the prompt fails. */
            }
            if (!accepted || actionSignal.aborted) {
                refused = true;
                throw new Error('Site access was denied');
            }
            allowed.add(url.origin);
        };
        let queue: Promise<void> = Promise.resolve();
        const controller = new AbortController();
        const stop = () => {
            sandbox.stop(new Error('Browser call was cancelled'));
            controller.abort();
        };
        const timer = setTimeout(
            () => {
                timedOut = true;
                sandbox.stop(new Error('Browser call timed out'));
                controller.abort();
            },
            Math.max(0, 45_000 - (Date.now() - started))
        );
        signal.addEventListener('abort', stop, { once: true });
        const unwatch = this.broker.watch(this.owner, reason => {
            if (!handedOff) {
                leaseStop = reason;
                sandbox.stop(new Error(reason));
                controller.abort();
            }
        });
        const action = async (
            raw: Record<string, unknown>,
            actionSignal: AbortSignal,
            historyOnly = false
        ): Promise<string> => {
            if (handedOff) throw new Error('Browser control was handed to the user');
            if (raw.type === 'native') {
                if (!persistent) throw new Error('Native computer actions require the computer CLI');
                const names = [
                    'list_apps',
                    'get_app_state',
                    'click',
                    'type_text',
                    'press_key',
                    'scroll',
                    'screenshot',
                ] as const;
                if (
                    typeof raw.name !== 'string' ||
                    !names.some(name => name === raw.name) ||
                    typeof raw.args !== 'object' ||
                    raw.args === null
                )
                    throw new Error('Invalid native computer action');
                if (raw.name === 'screenshot') {
                    const args = raw.args as Record<string, unknown>;
                    if (
                        Object.keys(args).some(key => key !== 'app' && key !== 'window') ||
                        typeof args.app !== 'string' ||
                        (args.window !== undefined && (!Number.isInteger(args.window) || (args.window as number) < 0))
                    )
                        throw new Error('Invalid screenshot target');
                }
                if (raw.name === 'get_app_state') {
                    const args = raw.args as Record<string, unknown>;
                    if (args.window !== undefined && (!Number.isInteger(args.window) || (args.window as number) < 0))
                        throw new Error('Window must be a nonnegative index');
                }
                const response = await this.broker.native(
                    this.owner,
                    raw.name as (typeof names)[number],
                    JSON.stringify(raw.args),
                    actionSignal
                );
                const result = JSON.parse(response) as {
                    isError?: boolean;
                    content?: { type: string; text?: string; mimeType?: string; data?: string }[];
                };
                const text = (result.content ?? [])
                    .filter(item => item.type === 'text')
                    .map(item => item.text ?? '')
                    .join('\n');
                if (result.isError) throw new Error(text || 'Native computer action failed');
                const capture = result.content?.find(item => item.type === 'image');
                if (
                    capture &&
                    (capture.mimeType === 'image/png' || capture.mimeType === 'image/jpeg') &&
                    capture.data
                ) {
                    if (image) throw new Error('Only one screenshot is allowed per call');
                    image = { mimeType: capture.mimeType, data: capture.data };
                }
                return text;
            }
            if (raw.type === 'wait') {
                if (typeof raw.ms !== 'number' || !Number.isFinite(raw.ms) || raw.ms < 0 || raw.ms > 10_000)
                    throw new Error('wait takes milliseconds from 0 to 10000');
                await new Promise<void>((resolve, reject) => {
                    const id = setTimeout(() => {
                        actionSignal.removeEventListener('abort', abort);
                        resolve();
                    }, raw.ms as number);
                    const abort = () => {
                        clearTimeout(id);
                        reject(new Error('Browser call was cancelled'));
                    };
                    actionSignal.addEventListener('abort', abort, { once: true });
                    if (actionSignal.aborted) abort();
                });
                return '';
            }
            if (this.leaseId && !this.broker.valid(this.owner, this.leaseId)) this.leaseId = undefined;
            const attach = raw.type === 'attachSelected';
            const goto = raw.type === 'goto';
            const resume = raw.type === 'resume';
            if (persistent && !this.leaseId && !attach && !goto && !resume)
                await action({ type: 'resume' }, actionSignal);
            if (this.locationUnknown && !goto && !attach) throw new Error('Open a page before continuing');
            // The probe is best effort: it does not bind later input to this document.
            if (this.leaseId && !goto && !attach) {
                let context: BrowserContext;
                try {
                    context = await this.broker.probe(this.owner, this.leaseId, actionSignal, callTitle);
                } catch (error) {
                    this.locationUnknown = true;
                    throw error;
                }
                if (context.top.kind === 'site') await approve(context.top.origin, actionSignal);
                else if (context.top.kind !== 'local-file' || !this.localAttachment)
                    throw new Error('Open a page before continuing');
            }
            const candidate = resume
                ? { type: 'open', url: 'https://example.com/', resume: true }
                : attach
                  ? { type: 'open', url: 'https://example.com/', attachSelected: true }
                  : goto
                    ? { type: this.leaseId ? 'navigate' : 'open', url: raw.url }
                    : raw;
            const parsed = browserActionSchema.safeParse(candidate);
            if (!parsed.success) throw new Error('Invalid browser action');
            const request: BrowserAction = parsed.data;
            if (
                (request.type === 'open' && !attach && !resume) ||
                (request.type === 'navigate' && request.url !== undefined)
            ) {
                let url: URL;
                try {
                    url = new URL(request.url as string);
                } catch {
                    throw new Error('Invalid browser URL');
                }
                if (url.protocol !== 'http:' && url.protocol !== 'https:')
                    throw new Error('Browser navigation accepts only http and https URLs');
                await approve(url.href, actionSignal);
            }
            if (!goto && !this.locationUnknown && this.currentUrl)
                await approve(this.currentUrl, actionSignal, this.currentGeneration);
            if (request.type === 'screenshot' && image && !historyOnly)
                throw new Error('Only one screenshot is allowed per browser call');
            let response;
            try {
                if (request.type === 'open') {
                    response = await this.broker.open(this.owner, request.url, actionSignal, {
                        ...(attach && { attachSelected: true }),
                        ...(resume && { resume: true }),
                        ...(callTitle && { callTitle }),
                    });
                    this.leaseId = response.leaseId;
                } else {
                    if (!this.leaseId) throw new Error('Open a page or attach the selected page first');
                    response = await this.broker.action(
                        this.owner,
                        this.leaseId,
                        request,
                        actionSignal,
                        undefined,
                        callTitle
                    );
                }
            } catch (error) {
                // A failed action may have navigated without returning its destination. Do not trust the old URL or
                // surface the desktop's error, which can include text from the page at the unknown destination.
                this.locationUnknown = true;
                this.localAttachment = undefined;
                const message = error instanceof Error ? error.message : '';
                const safe: string[] = [
                    BROWSER_ERROR.paused,
                    BROWSER_ERROR.tabHidden,
                    BROWSER_ERROR.updateRequired,
                    BROWSER_ERROR.remoteUnavailable,
                    BROWSER_ERROR.unsupported,
                    BROWSER_ERROR.invalidAction,
                ];
                const refs = [
                    'ref' in request ? request.ref : undefined,
                    'target' in request && 'ref' in request.target ? request.target.ref : undefined,
                    'from' in request && 'ref' in request.from ? request.from.ref : undefined,
                    'to' in request && 'ref' in request.to ? request.to.ref : undefined,
                ];
                for (const ref of refs) {
                    if (typeof ref === 'number')
                        safe.push(
                            BROWSER_ERROR.staleRef(ref),
                            BROWSER_ERROR.missingRef(ref),
                            BROWSER_ERROR.offscreenRef(ref),
                            BROWSER_ERROR.disabledRef(ref),
                            BROWSER_ERROR.hiddenRef(ref)
                        );
                }
                throw new Error(safe.includes(message) ? message : 'Browser action failed');
            }
            const result = response.result;
            try {
                if (attach && result.url.startsWith('file:'))
                    this.localAttachment = { url: result.url, generation: result.generation, leaseId: this.leaseId! };
                if (resume && result.url.startsWith('file:') && session?.entry.localAttachment) {
                    const saved = session.entry.localAttachment;
                    if (saved.url !== result.url || saved.generation !== result.generation)
                        throw new Error('Selected file has changed');
                    const context = await this.broker.probe(this.owner, this.leaseId!, actionSignal, callTitle);
                    if (context.top.kind !== 'local-file') throw new Error('Selected file identity is unavailable');
                    this.localAttachment = { ...saved, leaseId: this.leaseId! };
                }
                await approve(result.url, actionSignal, result.generation);
                if (!this.broker.publishApproved(this.owner, this.leaseId!, response.actionId))
                    throw new Error('Browser lease is unavailable');
                if (session && attach && this.localAttachment)
                    session.entry.localAttachment = {
                        url: this.localAttachment.url,
                        generation: this.localAttachment.generation,
                    };
                else if (session && (goto || result.url !== session.entry.localAttachment?.url))
                    session.entry.localAttachment = undefined;
            } catch (error) {
                this.locationUnknown = true;
                this.broker.discardResult(this.owner, this.leaseId!, response.actionId);
                throw error;
            }
            if (result.uiImage || (historyOnly && result.image)) uiImage = result.uiImage ?? result.image;
            this.currentUrl = result.url;
            this.currentGeneration = result.generation;
            this.locationUnknown = false;
            if (request.type === 'screenshot') {
                if (!result.image) throw new Error('Browser screenshot was unavailable');
                if (!historyOnly) image = result.image;
            }
            if (request.type === 'observe') observed = true;
            else if (!['screenshot', 'logs', 'find'].includes(request.type)) {
                acted = true;
                observed = false;
            }
            if (request.type === 'handoff') {
                handedOff = true;
                handoffText =
                    [result.text, ...(result.notices ?? [])].filter(Boolean).join('\n') ||
                    'Browser control was handed to the user';
                sandbox.stop(new Error(handoffText));
            }
            const outcome =
                result.text ??
                (request.type === 'open' || request.type === 'navigate'
                    ? `Page: ${result.title || '(untitled)'}\nURL: ${result.url}\nGeneration: ${result.generation}`
                    : ['click', 'hover', 'drag', 'type', 'key', 'setValue', 'select', 'scroll'].includes(request.type)
                      ? `${request.type} sent`
                      : '');
            return [outcome, ...(result.notices ?? [])].filter(Boolean).join('\n');
        };
        try {
            const result = await sandbox.run({
                runtime: {
                    source: persistent
                        ? RUNTIME.replace(
                              "return body => then.call(body(), value => toText(value,'result'));",
                              "return promise => then.call(promise, result => toText(result.value,'result'));"
                          )
                        : RUNTIME,
                    file: 'browser-runtime.js',
                },
                argsText: 'null',
                script: { source: persistent ? code : `(async () => {${code}\n})`, file: 'browser.js' },
                host: define => {
                    define('log', value => {
                        if (logs.length < 24_001) logs += `${sandbox.read(value).slice(0, 24_001)}\n`;
                        return undefined;
                    });
                    define('action', value => {
                        let raw: Record<string, unknown>;
                        try {
                            raw = JSON.parse(sandbox.read(value));
                        } catch {
                            return sandbox.rejectedPromise('Invalid browser action');
                        }
                        if (raw.type !== 'wait' && ++count > 200) {
                            sandbox.stop(new Error('Browser call exceeded 200 actions'));
                            return sandbox.rejectedPromise('Browser call exceeded 200 actions');
                        }
                        return sandbox.launch(s => {
                            const next = queue.then(async () => {
                                if (s.aborted || sandbox.stopped) throw new Error('Browser call was cancelled');
                                try {
                                    return await action(raw, AbortSignal.any([s, controller.signal]));
                                } catch (error) {
                                    if (refused || (error instanceof Error && error.message === BROWSER_ERROR.paused))
                                        sandbox.stop(
                                            error instanceof Error ? error : new Error('Site access was denied')
                                        );
                                    throw error;
                                }
                            });
                            queue = next.then(
                                () => undefined,
                                () => undefined
                            );
                            return next;
                        });
                    });
                },
            });
            let diff = '';
            if (acted && !observed && !handedOff && this.leaseId) {
                if (++count > 200) throw new Error('Browser call exceeded 200 actions');
                diff = await action({ type: 'observe' }, controller.signal);
            }
            if (this.leaseId && count > 0 && !handedOff && !uiImage && !controller.signal.aborted && count < 200) {
                count++;
                try {
                    await action({ type: 'screenshot' }, controller.signal, true);
                } catch (error) {
                    if (refused || signal.aborted || controller.signal.aborted) throw error;
                    // A failed thumbnail must not turn an otherwise successful call into a failure.
                }
            }
            const value = result === null ? '' : typeof result === 'string' ? result : JSON.stringify(result);
            const text = output([manual, value, logs.trimEnd(), diff], true);
            return { text, ...(image && { image }), ...(uiImage && { uiImage }) };
        } catch (error) {
            if (refused) throw new Error(output([refusal, manual]));
            if (handedOff) return { text: output([manual, handoffText, logs.trimEnd()]) };
            let diff = '';
            if (
                !signal.aborted &&
                !controller.signal.aborted &&
                acted &&
                !observed &&
                this.leaseId &&
                !this.locationUnknown &&
                count < 200
            ) {
                try {
                    diff = await action({ type: 'observe' }, controller.signal);
                } catch {
                    if (refused) throw new Error(output([refusal, manual]));
                    /* Keep the script failure when a fresh observation is unavailable. */
                }
            }
            if (signal.aborted)
                throw new Error(output([error instanceof Error ? error.message : String(error), manual]));
            const message = timedOut
                ? 'Browser call timed out'
                : (leaseStop ?? (error instanceof Error ? error.message : String(error)));
            throw new Error(output([manual, message, logs.trimEnd(), diff], true));
        } finally {
            clearTimeout(timer);
            unwatch();
            controller.abort();
            signal.removeEventListener('abort', stop);
            if (this.leaseId) this.broker.clearCallTitle(this.owner, this.leaseId);
            session?.release();
            this.busy = false;
        }
    }
}
