import { readFileSync } from 'node:fs';
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const groups = new Map();
for (const r of rows) {
  const key = `${r.scenario}${r.slowMs ? `(slow ${r.slowMs}ms)` : ''} ${r.path}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(r);
}
for (const [key, list] of groups) {
  const avg = f => { const v = list.map(f).filter(x => x !== null && x !== undefined); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length) : null; };
  const f = x => x === null ? '-' : Number(x).toFixed(1);
  console.log(`${key.padEnd(30)} n=${list.length} wireKB/s=${f(avg(r => r.wireBytes / 1024 / (r.elapsedMs / 1000)))} delivered/s=${f(avg(r => r.deliveredPerSec))} captured=${f(avg(r => r.captured))} dropped=${f(avg(r => r.dropped))} maxPending=${f(avg(r => r.maxPending))} KB/frame=${f(avg(r => r.wireBytes / 1024 / r.delivered))} jsonOverhead%=${f(avg(r => r.framingOverheadPct))} cpuH=${f(avg(r => r.cpuPct.harness))} cpuC=${f(avg(r => r.cpuPct.chromium))} age50=${f(avg(r => r.ageMs?.p50))} age90=${f(avg(r => r.ageMs?.p90))} decode50=${f(avg(r => r.decodeMs?.p50))} c2f50=${f(avg(r => r.clickToFrameMs?.p50))} c2f90=${f(avg(r => r.clickToFrameMs?.p90))} misses=${f(avg(r => r.clickMisses))} inRTT50=${f(avg(r => r.inputRttMs?.p50))} inRTT90=${f(avg(r => r.inputRttMs?.p90))}`);
}
