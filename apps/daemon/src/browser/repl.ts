import { BROWSER_ERROR, browserActionSchema } from '@clowdy/protocol';

import { cut } from '../runs/tool-kit';
import { BRIDGE_SOURCE } from '../sandbox/bridge';
import { createEngine, SANDBOX_LIMITS, SandboxRun } from '../sandbox/engine';

import type { BrowserAction, BrowserImage } from '@clowdy/protocol';
import type { BrowserBroker, BrowserOwner } from './broker';

const MANUAL = `Browser JavaScript: use await tab.goto(url) for http/https pages or await tab.attachSelected() to attach the page the user selected, including a local page. Then await tab.getAXState({mode, full}) to read numbered refs; later reads return diffs unless full is true. Refs become stale after navigation; read again before acting. Use tab.find({role,name,text,max}), click(target, options), hover(target), drag(from,to,options), typeText(ref,text), pressKey(ref,key), setValue(ref,value), selectOption(ref,option), scroll(refOrPoint,direction,pages), back(), forward(), reload(), screenshot(options), wait(ms), logs(options), dialog.accept(text), dialog.dismiss(), and requestUserTakeover(reason,message). A target is a ref number or {x,y}; scroll also accepts [x,y]. Use log(message) to return information. Scripts do not retain variables between calls. Ask the user before entering passwords, paying, or taking irreversible actions. For authentication or CAPTCHA, use requestUserTakeover and end the turn.`;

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
}

/** Per-run state: the broker remains the authority for lease ownership. */
export class BrowserRepl {
    private leaseId?: string;
    private manual = false;
    private busy = false;
    constructor(
        private readonly broker: BrowserBroker,
        private readonly owner: BrowserOwner
    ) {}

    async execute(code: string, signal: AbortSignal): Promise<BrowserReplResult> {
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
        let logs = '';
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
        const action = async (raw: Record<string, unknown>, actionSignal: AbortSignal): Promise<string> => {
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
            }
            if (request.type === 'screenshot' && image)
                throw new Error('Only one screenshot is allowed per browser call');
            let response;
            if (request.type === 'open') {
                response = await this.broker.open(
                    this.owner,
                    request.url,
                    actionSignal,
                    attach ? { attachSelected: true } : undefined
                );
                this.leaseId = response.leaseId;
            } else {
                if (!this.leaseId) throw new Error('Open a page or attach the selected page first');
                response = await this.broker.action(this.owner, this.leaseId, request, actionSignal);
            }
            const result = response.result;
            if (request.type === 'screenshot') {
                if (!result.image) throw new Error('Browser screenshot was unavailable');
                image = result.image;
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
                                    if (error instanceof Error && error.message === BROWSER_ERROR.paused)
                                        sandbox.stop(error);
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
                const response = await this.broker.action(
                    this.owner,
                    this.leaseId,
                    { type: 'observe' },
                    controller.signal
                );
                diff = [response.result.text, ...(response.result.notices ?? [])].filter(Boolean).join('\n');
            }
            const value = result === null ? '' : typeof result === 'string' ? result : JSON.stringify(result);
            const text = output([manual, value, logs.trimEnd(), diff], true);
            return { text, ...(image && { image }) };
        } catch (error) {
            if (handedOff) return { text: output([manual, handoffText, logs.trimEnd()]) };
            let diff = '';
            if (!signal.aborted && !controller.signal.aborted && acted && !observed && this.leaseId && count < 200) {
                try {
                    const response = await this.broker.action(
                        this.owner,
                        this.leaseId,
                        { type: 'observe' },
                        controller.signal
                    );
                    diff = [response.result.text, ...(response.result.notices ?? [])].filter(Boolean).join('\n');
                } catch {
                    /* Keep the script failure when a fresh observation is unavailable. */
                }
            }
            if (signal.aborted) throw error;
            const message = timedOut
                ? 'Browser call timed out'
                : (leaseStop ?? (error instanceof Error ? error.message : String(error)));
            throw new Error(output([manual, message, logs.trimEnd(), diff], true));
        } finally {
            clearTimeout(timer);
            unwatch();
            controller.abort();
            signal.removeEventListener('abort', stop);
            this.busy = false;
        }
    }
}
