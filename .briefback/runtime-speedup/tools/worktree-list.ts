// Throwaway: times projectWorktrees per project on a cloned database, with every git spawn recorded.
import { Database } from 'bun:sqlite';
const spawns: { cmd: string; cwd: string; ms: number; at: number }[] = [];
const real = Bun.spawn; const t00 = performance.now();
(Bun as any).spawn = (...a: any[]) => { const s = performance.now(); const p = (real as any)(...a); const cmd = Array.isArray(a[0]) ? a[0] : a[0].cmd; const cwd = (Array.isArray(a[0]) ? a[1]?.cwd : a[0].cwd) ?? ''; p.exited.then(() => spawns.push({ cmd: cmd.filter((x: string) => !x.startsWith('-c') && !x.includes('=')).slice(0, 5).join(' '), cwd, ms: performance.now() - s, at: s - t00 })); return p; };
const { projectWorktrees } = await import('./src/domain/worktrees');
const { getProject } = await import('./src/domain/projects').then(async m => m as any).catch(() => ({})) as any;
const projectsDb = await import('./src/db/projects').catch(() => ({})) as any;
const db = new Database('/tmp/clowdy-perf/data/clowdy.db'); const store: any = { db, read: (f: any) => f() };
const get = projectsDb.getProject ?? getProject;
for (const { id } of db.query('select id from projects').all() as any[]) {
  spawns.length = 0; const s = performance.now(); let n = 0;
  try { const g = await projectWorktrees(store, get(db, id)); n = g.reduce((x: number, y: any) => x + y.worktrees.length, 0); } catch (e) { console.log(id, 'ERR', String(e).slice(0, 200)); }
  const total = performance.now() - s; const by = new Map<string, { n: number; ms: number; max: number }>();
  for (const x of spawns) { const k = x.cmd.replace(/[0-9a-f]{40}/g, '<oid>'); const e = by.get(k) ?? { n: 0, ms: 0, max: 0 }; e.n++; e.ms += x.ms; e.max = Math.max(e.max, x.ms); by.set(k, e); }
  console.log(`\n${id} ${n} worktrees ${Math.round(total)}ms, ${spawns.length} spawns`);
  for (const [k, e] of [...by].sort((a, b) => b[1].ms - a[1].ms).slice(0, 6)) console.log(`  ${e.n}x sum ${Math.round(e.ms)} max ${Math.round(e.max)}  ${k.slice(0, 130)}`);
}
process.exit(0);
