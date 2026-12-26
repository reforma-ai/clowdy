const text = await Bun.file(`${process.env.HOME}/Library/Application Support/Clowdy Dev/daemon/daemon.log`).text();
type R = { exec: number[]; queued: number[]; slow: number; timeout: number };
const all = new Map<string, R>(), days = new Map<string, number>(), sock: number[] = [];
for (const line of text.split('\n')) {
  const s = line.startsWith('[clowdy] interactive socket'), r = line.startsWith('[clowdy] interactive request');
  if (!s && !r) continue;
  let j: any; try { j = JSON.parse(line.slice(line.indexOf('{'))); } catch { continue; }
  if (s) { if (j.event === 'drained') sock.push(j.backpressuredMs); continue; }
  const key = `${j.transport} ${j.method} ${j.route} [${j.lane}]`;
  const e = all.get(key) ?? { exec: [], queued: [], slow: 0, timeout: 0 }; all.set(key, e);
  if (j.event === 'slow') e.slow++; else if (j.event === 'timeout') e.timeout++;
  else if (j.event?.startsWith('http:')) { e.exec.push(j.executionMs ?? 0); e.queued.push(j.queuedMs ?? 0); }
  days.set(j.at.slice(0, 10), (days.get(j.at.slice(0, 10)) ?? 0) + 1);
}
const q = (a: number[], p: number) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : 0;
console.log('slow  tmo  done  exec50 exec95 queue50 queue95 route');
for (const [k, e] of [...all].sort((a, b) => b[1].slow - a[1].slow).slice(0, 35))
  console.log([e.slow, e.timeout, e.exec.length, q(e.exec, .5), q(e.exec, .95), q(e.queued, .5), q(e.queued, .95)].map(n => String(Math.round(n!)).padStart(6)).join(' '), k);
console.log('days', [...days].slice(-14)); console.log('backpressure n/p50/p95/max', sock.length, q(sock, .5), q(sock, .95), Math.max(0, ...sock));
