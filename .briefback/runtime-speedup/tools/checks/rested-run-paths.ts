// A run that rests in a subfolder of a worktree, and one named through a symlink: is the kept count forgotten?
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2]!; const w = realpathSync(mkdtempSync('/tmp/clowdy-perf/cwd-')); process.env.CLOWDY_DATA_DIR = join(w, 'data');
const s: any = await import(`${root}/apps/daemon/src/git/state.ts`);
const repo = join(w, 'repo'); mkdirSync(join(repo, 'sub'), { recursive: true }); Bun.spawnSync(['git', 'init', '-q'], { cwd: repo }); symlinkSync(repo, join(w, 'link'));
let n = 0; const rest = (cwd: string) => s.treeReadsAfterRest([{ data: { type: 'run.upserted', run: { id: `r${n++}`, status: 'succeeded' } } }], new Set(), () => cwd);
for (const [name, cwd] of [['root', repo], ['subfolder', join(repo, 'sub')], ['symlink', join(w, 'link')]] as const) {
  s.forgetTreeReads(); const before = await s.changedFiles(repo); writeFileSync(join(repo, `new-${name}`), 'x'); rest(cwd);
  console.log(name, before, '->', await s.changedFiles(repo), '(expected', before + 1 + ')');
}
rmSync(w, { recursive: true });
