// usage: bun write-stalls.ts ; paced streamed writes on a scratch database: time on the event loop with the checkpoint in the commit and in a worker
import { Database } from 'bun:sqlite'; import { rmSync } from 'node:fs'; import { $ } from 'bun';
const src = `import { Database } from 'bun:sqlite'; let db; onmessage = e => { if (e.data.path) { db = new Database(e.data.path); db.run('PRAGMA synchronous=NORMAL'); return; } const a = Date.now() + performance.now() % 1; const r = db.query('PRAGMA wal_checkpoint(PASSIVE)').get(); postMessage({ ...r, a, b: Date.now() + performance.now() % 1 }); };`;
const go = async (mode: string, every: number) => {
  const p = '/tmp/clowdy-perf/k.db'; for (const s of ['', '-wal', '-shm']) rmSync(p + s, { force: true }); await $`cp -c /tmp/clowdy-perf/data/clowdy.db ${p}`;
  const db = new Database(p); for (const x of ['journal_mode=WAL', 'synchronous=NORMAL', 'busy_timeout=5000']) db.run('PRAGMA ' + x);
  let w: Worker | undefined, busy = false; const cps: any[] = [];
  if (mode !== 'main') { db.run('PRAGMA wal_autocheckpoint=16000'); w = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' }))); w.postMessage({ path: p }); w.onmessage = e => { busy = false; cps.push(e.data); }; }
  const ids = db.query('select id from stream_items order by random() limit 60').all() as any[]; const up = db.query('update stream_items set body=? where id=?'); const ev = db.query("insert into events (at, project_id, type, data) values (1,'p','x',?)");
  const slow: any[] = []; const t: number[] = []; const end = performance.now() + 9000; let i = 0, last = performance.now(); const body = '{"kind":"assistant","text":"' + 'x'.repeat(9000) + '"}';
  const tx = db.transaction((id: string) => { up.run(body + ' '.repeat(i % 7), id); ev.run(body); });
  while (performance.now() < end) { const at = Date.now(); const a = performance.now(); tx.immediate(ids[i++ % ids.length].id); const d = performance.now() - a; t.push(d); if (d > 4) slow.push({ at, d }); if (w && !busy && performance.now() - last > every) { busy = true; last = performance.now(); w.postMessage({}); } if (i % 3 === 0) await Bun.sleep(12); }
  await Bun.sleep(300); t.sort((a, b) => a - b); const q = (x: number) => t[Math.min(t.length - 1, Math.floor(t.length * x))]!.toFixed(1);
  const during = slow.filter(s => cps.some(c => s.at <= c.b && s.at + s.d >= c.a)), after = slow.filter(s => !during.includes(s) && cps.some(c => s.at > c.b && s.at - c.b < 60));
  console.log(mode, every, 'n', t.length, 'p99', q(.99), 'p99.9', q(.999), 'max', q(1), 'sum>4ms', slow.reduce((a, s) => a + s.d, 0).toFixed(0), 'slow', slow.length, 'during', during.length, 'justafter', after.length, 'cp', cps.length, 'cpms', cps.map(c => Math.round(c.b - c.a)).join(','), 'pages', cps.map(c => c.log).slice(0, 6).join(','));
  w?.terminate(); db.close(); for (const s of ['', '-wal', '-shm']) rmSync(p + s, { force: true });
};
for (const [m, e] of [['main', 0], ['worker', 2000], ['worker', 500], ['main', 0], ['worker', 2000], ['worker', 6000]] as const) await go(m, e);
