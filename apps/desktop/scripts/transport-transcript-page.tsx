import '../src/renderer/styles';

import { observer } from 'mobx-react-lite';
import { createRoot } from 'react-dom/client';

import { FixtureTransport } from '../src/renderer/daemon/fixtureTransport';
import { overrideTransport } from '../src/renderer/daemon/testing';
import { RootStore } from '../src/renderer/stores/RootStore';
import { StreamView } from '../src/renderer/stream/StreamView';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const rows = Array.from({ length: 600 }, (_, i) => ({
    id: `transcript-${i + 1}`,
    seq: i + 1,
    at: 1700000000000 + i * 1000,
    body: {
        kind: i % 2 ? 'assistant' : 'user',
        text: `Message ${i + 1}: synthetic transcript content for stable scrolling`,
        done: true,
    },
}));
let cursor = 'cursor0';
let deltaReads = 0;
let resumes = 0;
let feedStatus: (status: any) => void = () => {};
const base = new FixtureTransport();
const transport = overrideTransport(base, {
    getHistory: async (_run, before) => {
        const below = rows.filter(row => row.seq < (before ?? Infinity));
        const items = below.slice(-200);
        return { items, cursor, eventCursor: 1000, ...(below.length > 200 && { before: items[0].seq }) } as any;
    },
    getHistoryChanges: async (_run, requested) => {
        if (requested !== 'cursor0') throw new Error('RootStore did not retain history cursor');
        deltaReads++;
        cursor = 'cursor1';
        return { changes: [{ item: rows[599] }], cursor, more: false, eventCursor: 1000 } as any;
    },
    subscribe: (at, onEvent, onStatus) => {
        resumes++;
        feedStatus = onStatus;
        return base.subscribe(at, onEvent, onStatus);
    },
});
const root = new RootStore(transport, { storage: { getItem: () => null, setItem: () => {} } });
console.log('transcript root load');
await root.load();
console.log('root ready', root.phase);
const stream = root.streams.of('transcript-run');
root.streams.hold(stream);
await stream.load();
console.log('stream ready', stream.status, stream.ids.length);
const View = observer(() => (
    <StreamView
        items={stream.items}
        history={
            stream.olderBefore
                ? {
                      loading: stream.loadingOlder,
                      error: stream.error,
                      load: () => stream.loadOlder(),
                  }
                : undefined
        }
    />
));
createRoot(document.getElementById('root')!).render(<View />);
const anchor = () => {
    const scroller = document.querySelector<HTMLElement>('[data-swipe-root]')!;
    const top = scroller.getBoundingClientRect().top;
    const row = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].find(
        el => el.getBoundingClientRect().bottom > top + 30
    )!;
    return { id: row.dataset.messageId!, y: row.getBoundingClientRect().top };
};
(window as any).acceptance = async () => {
    await sleep(500);
    const scroller = document.querySelector<HTMLElement>('[data-swipe-root]')!;
    scroller.scrollTop = 600;
    await sleep(150);
    const before = anchor();
    const older = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Load older messages'))!;
    older.click();
    await sleep(600);
    const afterOlder = document
        .querySelector<HTMLElement>(`[data-message-id="${before.id}"]`)!
        .getBoundingClientRect().top;
    if (stream.ids.length !== 400 || Math.abs(afterOlder - before.y) > 2)
        throw new Error('Older-page anchor moved: ' + JSON.stringify({ before, afterOlder, rows: stream.ids.length }));
    const recoveryBefore = anchor();
    rows[599] = { ...rows[599], body: { ...rows[599].body, text: 'Recovered authoritative tail' } };
    feedStatus('resync');
    for (let i = 0; i < 100 && (deltaReads === 0 || root.activity.resyncing); i++) await sleep(20);
    await sleep(400);
    const afterRecovery = document
        .querySelector<HTMLElement>(`[data-message-id="${recoveryBefore.id}"]`)!
        .getBoundingClientRect().top;
    if (
        deltaReads !== 1 ||
        resumes < 2 ||
        root.activity.resyncing ||
        (stream.items.at(-1)?.body as { text?: string })?.text !== 'Recovered authoritative tail' ||
        Math.abs(afterRecovery - recoveryBefore.y) > 2
    )
        throw new Error(
            'RootStore recovery or anchor failed: ' +
                JSON.stringify({ deltaReads, resumes, afterRecovery, recoveryBefore })
        );
    return {
        rows: stream.ids.length,
        olderAnchorShift: afterOlder - before.y,
        recoveryAnchorShift: afterRecovery - recoveryBefore.y,
        deltaReads,
        feedSubscriptions: resumes,
        recoveredTail: (stream.items.at(-1)?.body as { text?: string })?.text,
        syncStatus: root.syncStatus,
    };
};
