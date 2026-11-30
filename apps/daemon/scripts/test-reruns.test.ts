import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve(import.meta.dir, 'test-reruns.ts');
const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-reruns-'));
    dirs.push(dir);
    return dir;
}
function write(dir: string, file: string, contents: string) {
    writeFileSync(join(dir, file), contents);
}
function run(dir: string, mode: string) {
    return Bun.spawnSync([process.execPath, script, mode], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
}
function pending(dir: string) {
    return JSON.parse(readFileSync(join(dir, '.daemon-test-reruns/state.json'), 'utf8')).pending;
}
const pass = "import {test,expect} from 'bun:test'; test('works',()=>expect(1).toBe(1));";
const fail = "import {test,expect} from 'bun:test'; test('fails',()=>expect(1).toBe(2));";

test('records assertion and collection failures, then reruns every repaired file including spaces', () => {
    const dir = fixture();
    write(dir, 'a.test.ts', fail);
    write(dir, 'space name.test.ts', fail);
    write(dir, 'collection.test.ts', "throw new Error('collection');");
    write(dir, 'pass.test.ts', pass);
    expect(run(dir, 'record').exitCode).toBe(1);
    expect(pending(dir)).toEqual(['a.test.ts', 'collection.test.ts', 'space name.test.ts']);
    write(dir, 'a.test.ts', pass);
    write(dir, 'space name.test.ts', pass);
    write(dir, 'collection.test.ts', pass);
    const second = run(dir, 'failed');
    expect(second.exitCode).toBe(0);
    expect(second.stdout.toString()).toContain('not a full verification');
    expect(pending(dir)).toEqual([]);
});

test('refuses a missing recording and keeps a deleted failed file unresolved', () => {
    const dir = fixture();
    expect(run(dir, 'failed').exitCode).toBe(1);
    write(dir, 'gone.test.ts', fail);
    expect(run(dir, 'record').exitCode).toBe(1);
    rmSync(join(dir, 'gone.test.ts'));
    expect(run(dir, 'failed').exitCode).toBe(1);
    expect(pending(dir)).toEqual(['gone.test.ts']);
});

test('records preload failures and refuses overlapping runs', () => {
    const dir = fixture();
    write(dir, 'bunfig.toml', '[test]\npreload = ["./preload.ts"]\n');
    write(dir, 'preload.ts', "throw new Error('preload');");
    write(dir, 'one.test.ts', pass);
    expect(run(dir, 'record').exitCode).toBe(1);
    expect(pending(dir)).toEqual(['one.test.ts']);
    write(dir, 'preload.ts', '');
    const lock = join(dir, '.daemon-test-reruns/lock');
    mkdirSync(lock);
    expect(run(dir, 'failed').exitCode).toBe(1);
    rmSync(lock, { recursive: true });
    expect(run(dir, 'failed').exitCode).toBe(0);
});

test('interruption leaves unfinished files unresolved until they are rerun', async () => {
    const dir = fixture();
    write(
        dir,
        'slow.test.ts',
        "import {test} from 'bun:test'; test('wait', async()=>{await Bun.write('started', 'yes'); await Bun.sleep(30000)});"
    );
    const child = Bun.spawn([process.execPath, script, 'record'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    for (let i = 0; i < 200 && !(await Bun.file(join(dir, 'started')).exists()); i++) await Bun.sleep(20);
    expect(await Bun.file(join(dir, 'started')).exists()).toBe(true);
    child.kill();
    await child.exited;
    expect(pending(dir)).toEqual(['slow.test.ts']);
    expect(run(dir, 'failed').exitCode).toBe(1);
    rmSync(join(dir, '.daemon-test-reruns/lock'), { recursive: true });
    write(dir, 'slow.test.ts', pass);
    expect(run(dir, 'failed').exitCode).toBe(0);
    expect(pending(dir)).toEqual([]);
});

test('discovers Bun test extensions and hidden test files but skips hidden directories', () => {
    const dir = fixture();
    write(dir, 'module.test.mjs', "throw new Error('module collection');");
    write(dir, '.hidden.test.ts', fail);
    mkdirSync(join(dir, '.hidden'));
    writeFileSync(join(dir, '.hidden', 'ignored.test.ts'), fail);
    expect(run(dir, 'record').exitCode).toBe(1);
    expect(pending(dir)).toEqual(['.hidden.test.ts', 'module.test.mjs']);
});

test.skipIf(process.platform === 'win32')('refuses symlinks instead of silently missing linked tests', () => {
    const dir = fixture();
    write(dir, 'real.test.ts', pass);
    symlinkSync('real.test.ts', join(dir, 'linked.test.ts'));
    const result = run(dir, 'record');
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('symlink');
});

test('keeps a file unresolved when it exits successfully during collection or teardown', () => {
    const dir = fixture();
    write(dir, 'collection.test.ts', 'process.exit(0)');
    write(
        dir,
        'teardown.test.ts',
        "import {test,afterAll} from 'bun:test'; test('x',()=>{}); afterAll(()=>process.exit(0));"
    );
    const first = run(dir, 'record');
    expect(first.exitCode).toBe(1);
    expect(pending(dir)).toEqual(['collection.test.ts', 'teardown.test.ts']);
    write(dir, 'collection.test.ts', pass);
    write(dir, 'teardown.test.ts', pass);
    expect(run(dir, 'failed').exitCode).toBe(0);
    expect(pending(dir)).toEqual([]);
});

test('refuses a concurrent run while another run is active', async () => {
    const dir = fixture();
    write(
        dir,
        'slow.test.ts',
        "import {test} from 'bun:test'; test('wait', async()=>{await Bun.write('started', 'yes'); await Bun.sleep(500)});"
    );
    const child = Bun.spawn([process.execPath, script, 'record'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    for (let i = 0; i < 200 && !(await Bun.file(join(dir, 'started')).exists()); i++) await Bun.sleep(20);
    expect(await Bun.file(join(dir, 'started')).exists()).toBe(true);
    expect(run(dir, 'failed').exitCode).toBe(1);
    expect(await child.exited).toBe(0);
    expect(pending(dir)).toEqual([]);
});
