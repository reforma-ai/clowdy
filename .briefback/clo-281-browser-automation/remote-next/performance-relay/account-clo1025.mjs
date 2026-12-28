// CLO-1025 accounting for one run: for every input k, what the panel sent, what the server answered, what the page
// received (trusted, matched by position), and what became visible. Usage: bun account-clo1025.mjs <run-id>
// Reads runs/<id>.probe.json and runs/<id>.evidence.json. Times are ms from the start of the timed phase (probe clock).
const id = process.argv[2];
const here = new URL('.', import.meta.url).pathname;
const probe = JSON.parse(await Bun.file(`${here}runs/${id}.probe.json`).text());
const probeRaw = probe;
const evidence = JSON.parse(await Bun.file(`${here}runs/${id}.evidence.json`).text());
const tl = probe.timeline;
const sends = tl.filter(e => e.kind === 'control-send' || e.kind === 'http-send');
const results = tl.filter(e => e.kind === 'control-result' || e.kind === 'http-result');
const near = (a, b) => a != null && b != null && Math.abs(a - b) <= 0.012;
const rows = [];
for (const d of probe.dispatchTimes) {
    const [k, t, phase] = d;
    const x = 0.1 + 0.05 * (k - 1);
    const send = sends.find(e => near(e.x, x) && (e.kind === 'http-send' || e.phase === (probe.input === 'pointer' ? 'down' : 'click') || e.action === 'click' || e.phase === 'down'));
    const sendAll = sends.filter(e => near(e.x, x));
    const sid = send?.sendId;
    const result = sid != null ? results.find(r => r.resultId === sid) : results.find(r => r.kind === 'http-result' && near(r.x, x));
    const page = evidence.filter(e => e.trusted === true && near(e.x, x));
    const upSend = probe.input === 'pointer' ? sends.find(e => near(e.x, x) && e.phase === 'up') : undefined;
    const upResult = upSend?.sendId != null ? results.find(r => r.resultId === upSend.sendId) : undefined;
    const visible = probe.transitions.find(tr => tr.t > t && (phase === 'sequential' ? tr.c === (k % 2 ? 'blue' : 'red') : false));
    rows.push({k, phase, xPos: Number(x.toFixed(2)), dispatchMs: t, sendMs: send?.t ?? null, sendCount: sendAll.length, resultId: sid ?? null, result: result ? (result.status ?? (result.error ? 'error' : 'ok')) : null, pageCount: page.length, pageN: page.map(p => p.n), visibleMs: visible ? visible.t : null, upSendMs: upSend?.t ?? null, upResult: upResult ? (upResult.status ?? 'ok') : null});
}
const wire = sends.length;
const sentOk = rows.filter(r => r.sendCount > 0).length;
const receivedOk = rows.filter(r => r.pageCount > 0).length;
const extraPage = evidence.filter(e => !rows.some(r => near(0.1 + 0.05 * (r.k - 1), e.x))).length;
console.log(`run ${id} input=${probe.input} settleMs=${probe.settleMs} capability keyboard=${probe.capability.keyboard} pointer=${probe.capability.pointer} last dispatch=${probe.phase.lastDispatchMs} deadline=${probe.phase.deadlineMs}`);
console.log('k phase    x    dispatch  send(sendCount) id result   pageReceipts(n)  visible');
for (const r of rows) console.log(`${String(r.k).padEnd(2)} ${r.phase.padEnd(10)} ${String(r.xPos).padEnd(4)} ${String(r.dispatchMs).padEnd(9)} ${r.sendMs == null ? '-' : r.sendMs}(${r.sendCount})  ${String(r.resultId ?? '-').padEnd(4)} ${String(r.result ?? '-').padEnd(8)} ${r.pageCount}(${r.pageN.join('/') || '-'})  ${r.visibleMs ?? '-'}`);
console.log(`summary: inputs=${rows.length} wireSends=${wire} sentMatched=${sentOk} pageReceived=${receivedOk} pageEventsTotal=${evidence.length} pageEventsUnmatched=${extraPage}`);
console.log(`results: ${results.map(r => `${r.resultId ?? r.kind}:${r.status ?? (r.error ? 'error' : 'ok')}`).join(' ')}`);
