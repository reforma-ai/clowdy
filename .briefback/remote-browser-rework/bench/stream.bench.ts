/**
 * Hosted stream through an enrolled relay, with real Chromium. Run with run.sh; BENCH_DELAY is one way per hop,
 * so a round trip between the client and the device is four times it.
 */
import { test } from 'bun:test';
import { terminalTokenProtocol } from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamFrame,
    decodeHostedBrowserStreamServerMessage,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
} from '@clowdy/protocol/hostedBrowserStream';

import { relay } from './relay';

import type { HostedBrowserStreamControl, HostedBrowserStreamFrame } from '@clowdy/protocol/hostedBrowserStream';

const delay = Number(process.env.BENCH_DELAY ?? 25);
const rate = Number(process.env.BENCH_RATE ?? 0);
const text = '<p>The quick brown fox jumps over the lazy dog, 0123456789 and once again.</p>'.repeat(20);
const page = (extra: string, script: string) =>
    `<!doctype html><meta charset="utf-8"><style>body{font:16px sans-serif}#box{position:absolute;top:40px;width:80px;height:80px;background:#06f}</style>${extra}${text}<script>let n=0;const mark=v=>history.replaceState(null,'','#'+v);${script}</script>`;
const PAGES: Record<string, string> = {
    '/still': page('', `onclick=()=>mark(++n)`),
    '/motion': page(
        '<div id="box"></div>',
        `onclick=()=>mark(++n);const t=()=>{box.style.left=(performance.now()/4%600)+'px';requestAnimationFrame(t)};t()`
    ),
    '/type': page('<input id="field" autofocus style="width:400px">', `field.oninput=()=>mark(field.value.length);field.focus()`),
    '/type-iframe': page(
        '<input id="field" autofocus style="width:400px"><iframe srcdoc="ad"></iframe>',
        `field.oninput=()=>mark(field.value.length);field.focus()`
    ),
};
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value: number) => Math.round(value * 10) / 10;

test(
    'hosted stream',
    async () => {
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: request =>
                new Response(PAGES[new URL(request.url).pathname] ?? '', {
                    headers: { 'content-type': 'text/html' },
                }),
        });
        const f = await relay(delay, rate);
        const report: Record<string, unknown> = { label: process.env.BENCH_LABEL, delay, rate, roundTripMs: delay * 4 };

        async function open(path: string) {
            const sessionId = crypto.randomUUID();
            const started = performance.now();
            const opened = await f.remote(`projects/${f.projectId}/browser-target`, 'POST', {
                action: 'open-manual',
                sessionId,
                url: new URL(path, site.url).href,
                place: { folderId: f.folderId },
            });
            if (!opened.ok) throw new Error(`Open failed (${opened.status}): ${await opened.text()}`);
            const openMs = performance.now() - started;
            const socket = new WebSocket(
                `${f.base.replace('http', 'ws')}/v1/machines/${f.machineId}/daemon/v1/projects/${f.projectId}/browser-preview/stream?${new URLSearchParams({ sessionId, version: '1' })}`,
                { protocols: [HOSTED_BROWSER_STREAM_SUBPROTOCOL, terminalTokenProtocol(f.token)], headers: { origin: f.base } } as never
            );
            socket.binaryType = 'arraybuffer';
            let latest: HostedBrowserStreamFrame | undefined;
            let id = 0;
            let ended: string | undefined;
            const arrivals: number[] = [];
            const waiting = new Set<() => void>();
            const results = new Map<number, string>();
            socket.onmessage = event => {
                if (typeof event.data === 'string') {
                    const message = decodeHostedBrowserStreamServerMessage(event.data);
                    if (message?.type === 'control-result') results.set(message.id, message.status);
                    else ended = message?.type === 'end' ? message.reason : 'malformed';
                } else {
                    latest = decodeHostedBrowserStreamFrame(new Uint8Array(event.data))!;
                    arrivals.push(performance.now());
                    socket.send(encodeHostedBrowserStreamMessage({ type: 'ack', version: 1, sequence: latest.sequence }));
                }
                for (const wake of waiting) wake();
            };
            socket.onclose = () => {
                ended ??= 'closed';
                for (const wake of waiting) wake();
            };
            const until = (check: () => boolean, ms = 20_000) =>
                new Promise<number>((resolve, reject) => {
                    const timer = setTimeout(() => done(new Error('Timed out')), ms);
                    const done = (error?: Error) => {
                        clearTimeout(timer);
                        waiting.delete(wake);
                        if (error) reject(error);
                        else resolve(performance.now());
                    };
                    const wake = () => {
                        if (check()) done();
                        else if (ended) done(new Error(`Stream ended: ${ended}`));
                    };
                    waiting.add(wake);
                    wake();
                });
            await until(() => !!latest);
            const firstFrameMs = performance.now() - started;
            return {
                openMs,
                firstFrameMs,
                arrivals,
                until,
                hash: () => new URL(latest!.url).hash.slice(1),
                results,
                control(action: Record<string, unknown>) {
                    socket.send(
                        encodeHostedBrowserStreamMessage({
                            type: 'control',
                            version: 1,
                            id: ++id,
                            inputEpoch: 0,
                            revision: latest!.revision,
                            action: { sessionId, ...action } as HostedBrowserStreamControl,
                        })
                    );
                    return id;
                },
                async close() {
                    socket.close();
                    await f.remote(`projects/${f.projectId}/browser-preview`, 'POST', { action: 'close', sessionId });
                },
            };
        }

        async function clicks(viewer: Awaited<ReturnType<typeof open>>, count = 8) {
            const samples: number[] = [];
            for (let n = 1; n <= count; n++) {
                const sent = performance.now();
                viewer.control({ action: 'click', x: 0.5, y: 0.8 });
                samples.push((await viewer.until(() => Number(viewer.hash()) >= n)) - sent);
                await Bun.sleep(150);
            }
            return round(median(samples));
        }

        const still = await open('/still');
        report.openMs = round(still.openMs);
        report.firstFrameMs = round(still.firstFrameMs);
        await Bun.sleep(1000);
        report.clickToFrameMs = await clicks(still);
        await still.close();

        const motion = await open('/motion');
        await Bun.sleep(1500);
        const from = motion.arrivals.length;
        const began = f.links.client.bytes.down;
        await Bun.sleep(5000);
        report.framesPerSecond = round((motion.arrivals.length - from) / 5);
        report.megabytesPerSecond = round((f.links.client.bytes.down - began) / 5 / 1024 / 1024);
        report.clickDuringMotionMs = await clicks(motion);
        await motion.close();

        for (const [name, path] of [['typing', '/type'], ['typingWithIframe', '/type-iframe']] as const) {
            const field = await open(path);
            await Bun.sleep(1000);
            const sent = performance.now();
            try {
                // At most four in flight, as the viewer does.
                for (let n = 1; n <= 16; n++) {
                    if (n > 4) await field.until(() => field.results.has(n - 4));
                    field.control({ action: 'type', text: 'x' });
                }
                report[`${name}16Ms`] = round((await field.until(() => Number(field.hash()) >= 16)) - sent);
            } catch (error) {
                report[`${name}16Ms`] = String(error);
            }
            await field.close();
        }
        console.log(`BENCH ${JSON.stringify(report)}`);
        await f.close();
        site.stop(true);
    },
    180_000
);
