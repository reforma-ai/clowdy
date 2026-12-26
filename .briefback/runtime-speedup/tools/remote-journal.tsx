/** Populated actual-daemon journal check; temporary data only, no application process. */
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { HttpTransport } from '@clowdy/app/daemon/httpTransport';
import { StreamStore } from '@clowdy/app/stores/StreamStore';

import { appendItem, cutStream, updateItem } from '../../../apps/daemon/src/domain/items';
import { cleanTempDirs, startHarness } from '../../../apps/daemon/test/helpers';
import { syntheticDataset } from '../../../apps/desktop/scripts/transport-baseline-lib';
import { startLatencyProxy } from '../../../apps/desktop/scripts/transport-baseline-proxy';

import type { SocketLike } from '@clowdy/app/daemon/interactiveSocket';

const h = await startHarness();
const proxy = await startLatencyProxy(
    Number(new URL(h.url).port),
    { rttMs: 100, bandwidthBitsPerSecond: Number(process.env.RECOVERY_BPS) || undefined },
    745
);
let bytes = 0;
let requests = 0;
const transport = new HttpTransport({
    url: `http://127.0.0.1:${proxy.port}`,
    token: h.config.token,
    openSocket: (url, protocols) => {
        const socket = new WebSocket(url, protocols);
        socket.addEventListener('message', event => {
            bytes += new TextEncoder().encode(String(event.data)).length;
        });
        const send = socket.send.bind(socket);
        socket.send = data => {
            if (typeof data === 'string' && JSON.parse(data).type === 'request') requests++;
            send(data);
        };
        return socket as unknown as SocketLike;
    },
});
const store = new StreamStore(transport);
const results: Record<string, unknown> = {};
const wait = async (condition: () => boolean) => {
    const deadline = performance.now() + 15000;
    while (!condition()) {
        if (performance.now() > deadline) throw new Error('Recovery fixture deadline');
        await Bun.sleep(10);
    }
};
const measure = async (run: () => Promise<unknown>) => {
    const before = bytes;
    const sent = requests;
    const at = performance.now();
    await run();
    return { ms: performance.now() - at, socketPayloadBytes: bytes - before, requests: requests - sent };
};
let stop = () => {};
try {
    const { id } = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: id });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' });
    await Bun.sleep(200);
    const seed = syntheticDataset(745).chats.find(c => c.size === 'large')!;
    const rows = h.store.tx(() =>
        seed.items.map(item => appendItem(h.store, runId, { kind: 'note', text: item.text }))
    );
    const edited = rows.at(-2)!;
    const removed = rows.at(-1)!;
    const stream = store.of(runId);
    const release = store.hold(stream);
    results.initial = await measure(() => stream.load());
    if (stream.status !== 'ready' || stream.ids.length < 2000)
        throw new Error(`Initial page not ready: ${stream.status}, rows=${stream.ids.length}, error=${stream.error}`);
    const boundary = stream.olderBefore;
    const cursor = (await transport.getHistory(runId)).cursor!;
    results.cached = await measure(() => stream.load());
    if ((results.cached as { requests: number }).requests !== 0) throw new Error('Cache sent requests');
    let state = '';
    stop = transport.subscribe(
        h.store.headCursor(),
        () => {},
        status => {
            state = status;
        }
    );
    await wait(() => state === 'connected');
    proxy.dropAll();
    await wait(() => state !== 'connected');
    updateItem(h.store, runId, edited.seq, { kind: 'note', text: 'updated during disconnect' });
    cutStream(h.store, h.run(runId), removed.seq);
    const replacement = appendItem(h.store, runId, { kind: 'note', text: 'replacement at reused sequence' });
    const reconnectAt = performance.now();
    await wait(() => state === 'connected');
    results.feedReconnectMs = performance.now() - reconnectAt;
    // RootStore normally invokes this after recovery; explicit here to isolate the production stream's work.
    stop();
    await Bun.sleep(150);
    results.validRecovery = await measure(() => store.reloadAll());
    if (
        stream.items.find(item => item.id === edited.id)?.body.text !== 'updated during disconnect' ||
        stream.items.some(item => item.id === removed.id) ||
        !stream.items.some(item => item.id === replacement.id) ||
        stream.olderBefore !== boundary
    )
        throw new Error('Update/truncate/reused sequence or older-page boundary lost');
    const delta = await transport.getHistoryChanges(runId, cursor);
    if (delta.reset || delta.more || delta.changes.length !== 3)
        throw new Error('Retained cursor did not produce finite delta');
    results.deltaBodyBytes = new TextEncoder().encode(JSON.stringify(delta)).length;
    results.fullRecovery = await measure(() => stream.reload());
    if (stream.ids.length < 2000) throw new Error('Full recovery lost populated history');
    const full = await transport.getHistoryChanges(runId);
    results.fullBodyBytes = new TextEncoder().encode(JSON.stringify(full)).length;
    if (!full.reset || full.reset.some(item => item.id === removed.id))
        throw new Error('Full reset resurrected removed row');
    h.store.tx(() => {
        for (let i = 0; i < 10001; i++)
            updateItem(h.store, runId, edited.seq, { kind: 'note', text: 'expired cursor final value' });
    });
    let expired: Awaited<ReturnType<typeof transport.getHistoryChanges>>;
    results.expiredRecovery = await measure(async () => {
        expired = await transport.getHistoryChanges(runId, cursor);
    });
    if (
        !expired!.reset ||
        expired!.reset.find(item => item.id === edited.id)?.body.text !== 'expired cursor final value'
    )
        throw new Error('Expired cursor did not return authoritative reset');
    results.expiredRows = expired!.reset.length;
    results.seededRows = rows.length;
    results.assertions = [
        'populated initial history',
        'cache0requests',
        'feed reconnect',
        'updated item',
        'removed id absent',
        'reused sequence replacement',
        'older boundary retained',
        'valid cursor delta3/no reset',
        'full populated reset',
        'expired cursor authoritative reset',
    ];
    release();
    await writeFile(
        process.argv[2]!,
        JSON.stringify(
            {
                revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
                dirty: true,
                platform: `${process.platform} ${process.arch}`,
                path: 'real daemon; production HttpTransport/StreamStore under Bun; RTT100; seed745',
                results,
            },
            null,
            2
        )
    );
} finally {
    stop();
    store.dispose();
    transport.close();
    await proxy.close();
    await h.stop();
    cleanTempDirs();
}
