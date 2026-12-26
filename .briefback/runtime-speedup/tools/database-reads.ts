// usage: bun bench.ts <daemonDir> <db>
const [, , dir, dbPath] = process.argv;
import { Database } from 'bun:sqlite';
const { openDatabase } = await import(`${dir}/src/db/connection`);
const { Store } = await import(`${dir}/src/store`);
const snap = await import(`${dir}/src/domain/snapshots`);
const items = await import(`${dir}/src/domain/items`);
const chats = await import(`${dir}/src/db/chats`);
const act = await import(`${dir}/src/db/activity`);
const { MIGRATIONS } = await import(`${dir}/src/db/migrations`);
const t0 = performance.now(); const db: Database = openDatabase(dbPath, MIGRATIONS); console.log('open ms', (performance.now()-t0).toFixed(1));
let q = 0, rows = 0; let plans = new Map<string, string>(); let on = false;
const oq = db.query.bind(db); const wrapped = new WeakSet();
(db as any).query = (sql: string) => { const s: any = oq(sql); if (!wrapped.has(s)) { wrapped.add(s); for (const m of ['all','get','run','values']) { const o = s[m].bind(s); s[m] = (...a: any[]) => { const r = o(...a); if (on) { q++; rows += Array.isArray(r) ? r.length : r ? 1 : 0; if (!plans.has(sql) && /^\s*(select|with)/i.test(sql)) { try { const p = (new Database(dbPath, { readonly: true })).query('explain query plan ' + sql).all(...a).map((x: any) => x.detail).join(' | '); plans.set(sql, p); } catch (e) { plans.set(sql, 'ERR ' + e); } } } return r; }; } } return s; };
const store = new Store(db); store.forkable = () => true;
const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
const { createHash } = await import('node:crypto');
const out: any[] = [];
function b(name: string, fn: () => unknown, n = 15) {
  fn(); q = rows = 0; on = true; const v = fn(); on = false; const js = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  const ts: number[] = [], js_: number[] = []; for (let i = 0; i < n; i++) { const a = performance.now(); const r = fn(); const c = performance.now(); if (typeof r !== 'string') JSON.stringify(r); ts.push(c - a); js_.push(performance.now() - c); }
  out.push({ name, ms: +med(ts).toFixed(2), jsonMs: +med(js_).toFixed(2), queries: q, rows, kB: Math.round(js.length / 1024), hash: createHash('md5').update(js).digest('hex').slice(0, 8) });
}
const projects = oq('select project_id id, count(*) n from chats group by 1 order by n desc').all() as any[];
const big = projects[0].id;
const runs = oq("select run_id id, count(*) n from stream_items s join runs r on r.id=s.run_id where r.role='orchestrator' group by 1 order by n desc").all() as any[];
const top = runs[0].id, mid = runs[Math.floor(runs.length / 4)].id, half = runs[runs.length >> 1].id;
b('root snapshot', () => snap.rootSnapshot(store));
b('project snapshot (largest)', () => snap.projectSnapshot(store, big));
b('chat list', () => chats.listChats(db, big, { owner: true }));
b('chat search', () => chats.searchChats(db, big, 'daemon', undefined, '', 50));
for (const [l, r] of [['largest', top], ['p75', mid], ['median', half]] as any) {
  const MAX = Number.MAX_SAFE_INTEGER;
  const strip = (p: any) => { const { cursor, eventCursor, ...x } = p; return x; };
  b(`history first page ${l}`, () => strip(items.streamItemPage(store, r, MAX)));
  const p = items.streamItemPage(store, r, MAX);
  if (p.before) b(`history older page ${l}`, () => strip(items.streamItemPage(store, r, p.before)));
}
b('whole stream largest', () => items.streamItems(store, top, 0), 5);
const head = store.headCursor();
b('events: 200 newest', () => store.eventRowsAfter(head - 200, undefined, 200));
b('events: full catch-up', () => { let c = store.floorCursor(), n = 0; for (;;) { const r = store.eventBatchAfter(c, undefined, 200); n += r.rows.length; if (r.nextCursor === c) break; c = r.nextCursor; } return String(n); }, 3);
b('events: one project catch-up', () => { let c = store.floorCursor(), n = 0; for (;;) { const r = store.eventBatchAfter(c, big, 200); n += r.rows.length; if (r.nextCursor === c) break; c = r.nextCursor; } return String(n); }, 3);
console.table(out);
if (process.argv[4]) for (const [s, p] of plans) if (/SCAN|TEMP/.test(p)) console.log('PLAN', p, '\n    ', s.replace(/\s+/g, ' ').slice(0, 200));
