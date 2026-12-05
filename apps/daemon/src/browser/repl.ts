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
const refuse = name => defineProperty(globalThis,name,{get:()=>{throw new Error(name+' is unavailable')},set:()=>{throw new Error(name+' is unavailable')},configurable:false});
refuse('eval'); refuse('Function');
const construct = function(){throw new Error('Dynamic code is unavailable')};
for (const prototype of [getPrototypeOf(function(){}),getPrototypeOf(async function(){}),getPrototypeOf(function*(){}),getPrototypeOf(async function*(){})]) defineProperty(prototype,'constructor',{value:construct,writable:false,configurable:false});
freeze(Math); freeze(JSON); deepFreeze(tab);
for (const [name,value] of [['tab',tab],['log',freeze(log)]]) defineProperty(globalThis,name,{get:()=>value,configurable:false});
return body => then.call(body(), value => toText(value,'result'));
}`;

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
        private readonly approveSite: (origin: string, signal: AbortSignal) => Promise<boolean> = async () => false
    ) {}

    async execute(code: string, signal: AbortSignal, callTitle?: string): Promise<BrowserReplResult> {
        if (Buffer.byteLength(code, 'utf8') > 32 * 1024) throw new Error('Browser script exceeds 32 KiB');
        if (signal.aborted) throw new Error('Browser call was cancelled');
        if (this.busy) throw new Error('Browser call is already running');
        this.busy = true;
        const started = Date.now();
        let engine;
        try {
            engine = await createEngine(SANDBOX_LIMITS.heapBytes);
        } catch (error) {
            this.busy = false;
            throw error;
        }
        if (signal.aborted) {
            this.busy = false;
            throw new Error('Browser call was cancelled');
        }
        const sandbox = new SandboxRun(engine, {
            limits: SANDBOX_LIMITS,
            wording: { subject: 'browser script', waitsFor: 'the browser', calls: 'browser action' },
        });
        let count = 0;
        let acted = false;
        let observed = false;
        let handedOff = false;
        let handoffText = '';
        let timedOut = false;
        let leaseStop: string | undefined;
        const manual = this.manual ? '' : MANUAL;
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
            const candidate = attach
                ? { type: 'open', url: 'https://example.com/', attachSelected: true }
                : goto
                  ? { type: this.leaseId ? 'navigate' : 'open', url: raw.url }
                  : raw;
            const parsed = browserActionSchema.safeParse(candidate);
            if (!parsed.success) throw new Error('Invalid browser action');
            const request: BrowserAction = parsed.data;
            if ((request.type === 'open' && !attach) || (request.type === 'navigate' && request.url !== undefined)) {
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
                await approve(result.url, actionSignal, result.generation);
                if (!this.broker.publishApproved(this.owner, this.leaseId!, response.actionId))
                    throw new Error('Browser lease is unavailable');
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
                runtime: { source: RUNTIME, file: 'browser-runtime.js' },
                argsText: 'null',
                script: { source: `(async () => {${code}\n})`, file: 'browser.js' },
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
            this.busy = false;
        }
    }
}
