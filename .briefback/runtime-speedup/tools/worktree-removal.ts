// usage: bun remove.ts <daemonDir> <sourceTree> : answer time of workspace.remove and the time until the files are gone
import { mkdirSync, existsSync, readdirSync, realpathSync, rmSync } from 'node:fs'; import { $ } from 'bun'; const [, , dir, src] = process.argv;
const { openDatabase } = await import(`${dir}/src/db/connection`); const { Store } = await import(`${dir}/src/store`); const { removeWorktree } = await import(`${dir}/src/domain/workspaceRemoval`); const aside = await import(`${dir}/src/domain/removedTrees`).catch(() => undefined);
const { insertWorkspace } = await import(`${dir}/src/db/workspaces`); const { newId } = await import(`${dir}/src/ids`);
mkdirSync('/tmp/clowdy-perf/rmt', { recursive: true }); const root = `${realpathSync('/tmp/clowdy-perf/rmt')}/${crypto.randomUUID().slice(0, 6)}`; mkdirSync(root); const repo = `${root}/repo`, ws = `${root}/workspaces`, path = `${ws}/p/c/repo`;
await $`git clone -q --shared --no-checkout ${src} ${repo} && git -C ${repo} checkout -q -b base && git -C ${repo} worktree add -q -b work ${path}`.quiet();
const mods = (await $`find . -maxdepth 4 -name node_modules -prune -type d`.cwd(src).text()).trim().split('\n'); for (const m of mods) { mkdirSync(`${path}/${m}/..`, { recursive: true }); await $`cp -Rc ${src}/${m} ${path}/${m}`; }
const files = +(await $`find ${path} | wc -l`.text()); const store = new Store(openDatabase(`${root}/c.db`));
const project = { id: 'prj_1', name: 'P', folders: [{ id: 'f', name: 'repo', path: repo }] } as any;
store.db.run(`insert into projects (id,name,task_prefix,created_at) values ('prj_1','P','P',1)`);
store.db.query("insert into project_folders (id, project_id, path, position) values ('f','prj_1',?,0)").run(repo);
const { monitorEventLoopDelay } = await import('node:perf_hooks'); const h = monitorEventLoopDelay({ resolution: 5 }); h.enable();
const a = performance.now(); const r = await removeWorktree(store, { workspacesDir: ws }, project, { folderId: 'f', path, deleteBranch: true }, {} as any, {}); const answer = performance.now() - a;
await aside?.removedTreesDeleted(store); const gone = performance.now() - a; h.disable();
console.log(aside ? 'after ' : 'before', files, 'files, answer', (answer / 1000).toFixed(2), 's, files gone', (gone / 1000).toFixed(2), 's, loop delay max', (h.max / 1e6).toFixed(0), 'ms', JSON.stringify({ branchDeleted: r.branchDeleted, there: existsSync(path) }), readdirSync(ws));
store.db.close(); rmSync(root, { recursive: true, force: true }); process.exit(0);
