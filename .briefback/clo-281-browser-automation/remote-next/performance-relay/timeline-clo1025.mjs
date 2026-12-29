// CLO-1025 per-run timeline: page click receipts (evidence) against host click dispatch and panel controls/acks/frames.
// Usage: bun timeline-clo1025.mjs <run-id>   (times are ms from the start of the timed phase)
const id = process.argv[2];
const here = new URL('.', import.meta.url).pathname;
const rows = (await Bun.file(`${here}results-clo1025.jsonl`).text()).trim().split('\n').map(l => JSON.parse(l));
const row = rows.find(x => x.id === id);
const ev = JSON.parse(await Bun.file(`${here}runs/${id}.evidence.json`).text());
console.log(id, 'page click receipts n:', ev.map(e => e.n).join(','), '| all trusted:', ev.every(e => e.trusted === true));
console.log('dispatch [k, t]:', row.dispatchTimes.map(([k, t]) => `${k}@${t}`).join(' '));
console.log('visible latency per click:', row.clickLatencyMs.join(' '));
console.log('panel timeline:', row.timeline.map(([t, x]) => `${t}@${x}`).join(' '));
