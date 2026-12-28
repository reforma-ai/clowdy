// CLO-1025 summary: one line per run, then per-config medians of the per-run values. Usage: bun summarize-clo1025.mjs [results.jsonl]
import {readFileSync} from 'node:fs';
const file = process.argv[2] ?? new URL('./results-clo1025.jsonl', import.meta.url).pathname;
const rows = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const median = xs => {
    const a = xs.filter(x => x != null).sort((p, q) => p - q);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const f = (x, d = 1) => (x == null ? 'n/a' : Number(x).toFixed(d));
for (const r of rows) {
    console.log([
        r.id, `exit=${r.clientExit}`, `p50=${f(r.p50Ms)}`, `p90=${f(r.p90Ms)}`, `timeouts=${r.timeouts}`,
        `burstFinal=${f(r.burstFinalLatencyMs)}`, `delivered=${r.deliveredFrames}`, `presented=${r.presentedFrames}`,
        `acks=${r.acks}`, `controls=${r.controls}`, `http=${r.httpRequests}`, `downKB=${f(r.linkDownBytes / 1024, 0)}`,
        `upB=${r.linkUpBytes}`, `B/frame=${r.downBytesPerDeliveredFrame}`, `events=${r.eventsCount}`, `ordered=${r.eventsOrdered}`,
        `crop=${(r.cropSizes ?? []).join('/') || r.imageNatural}`, `phaseMs=${r.phaseMs}`, `load1=${(r.hostLoadBefore ?? '').split('averages:')[1]?.trim().split(' ')[0] ?? 'n/a'}`,
    ].join(' '));
}
console.log('\nper config (median of runs; n = runs):');
const configs = [...new Set(rows.map(r => `${r.mode} delay=${r.delayMs}`))];
for (const c of configs) {
    const rs = rows.filter(r => `${r.mode} delay=${r.delayMs}` === c);
    const ok = rs.filter(r => r.clientExit === 0);
    const med = k => f(median(ok.map(r => r[k])));
    console.log([c, `n=${rs.length} ok=${ok.length}`, `p50=${med('p50Ms')}`, `p90=${med('p90Ms')}`, `burstFinal=${med('burstFinalLatencyMs')}`,
        `delivered=${med('deliveredFrames')}`, `presented=${med('presentedFrames')}`, `downKB=${f(median(ok.map(r => r.linkDownBytes / 1024)), 0)}`,
        `B/frame=${f(median(ok.map(r => r.downBytesPerDeliveredFrame)), 0)}`, `ordered=${ok.filter(r => r.eventsOrdered).length}/${ok.length}`].join(' '));
}
