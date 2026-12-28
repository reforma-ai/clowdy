import { readFileSync } from 'node:fs';
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const key = r => [r.path, r.scenario, r.viewer ?? 'node', r.every ? `every${r.every}` : 'every1', r.maxFps ? `cap${r.maxFps}` : '-', r.slowMs ? `slow${r.slowMs}` : '-'].join(' | ');
const groups = new Map();
for (const r of rows) { if (!groups.has(key(r))) groups.set(key(r), []); groups.get(key(r)).push(r); }
const med = a => { const s = [...a].filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const rng = a => { const s = a.filter(v => v !== null && v !== undefined); return s.length ? `${Math.min(...s).toFixed(1)}–${Math.max(...s).toFixed(1)}` : '-'; };
const f = x => x === null || x === undefined ? '-' : Number(x).toFixed(1);
console.log('| path / scenario / viewer / thinning / cap / slow | n | delivered fps (median) | KB/s (median) | producer CPU % med [range] | viewer CPU % med | click→visible p50 / p90 (ms, median of runs) | dropped (med) |');
console.log('|---|---|---|---|---|---|---|---|');
for (const [k, list] of groups) {
  const kbs = list.map(r => r.wireBytes / 1024 / (r.elapsedMs / 1000));
  const prod = list.map(r => r.cpuPct.producerChromium ?? r.cpuPct.chromium);
  const view = list.map(r => r.cpuPct.viewerChromium);
  const p50 = list.map(r => r.clickToVisibleMs?.p50).filter(v => v !== undefined);
  const p90 = list.map(r => r.clickToVisibleMs?.p90).filter(v => v !== undefined);
  const vis = p50.length ? `${f(med(p50))} / ${f(med(p90))}` : '-';
  console.log(`| ${k} | ${list.length} | ${f(med(list.map(r => r.deliveredPerSec)))} | ${f(med(kbs))} | ${f(med(prod))} [${rng(prod)}] | ${view.some(v => v !== null && v !== undefined) ? f(med(view)) : '-'} | ${vis} | ${f(med(list.map(r => r.dropped)))} |`);
}
