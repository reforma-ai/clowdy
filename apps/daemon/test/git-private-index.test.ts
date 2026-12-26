import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { gitOutput } from '../src/domain/git';
import { acquirePrivateIndex, readHeadFast, resetPrivateIndexes, setPrivateIndexDir } from '../src/git/privateIndex';
import { countChanges, folderHead } from '../src/git/state';
import { placeStatus } from '../src/git/status';
import { cleanTempDirs, git, makeRepo, REAL_GIT, tempDir } from './helpers';

afterAll(cleanTempDirs);

afterEach(async () => {
    await resetPrivateIndexes(true);
    setPrivateIndexDir(undefined);
});

const placeOf = (path: string) => ({
    path,
    folder: { id: 'fld_1', name: 'repo', path },
});

/** Runs the exact baseline `git status --porcelain` without a private index for ground-truth comparison. */
async function baselineCount(cwd: string): Promise<number | undefined> {
    const out = await gitOutput(cwd, [
        '-c',
        'core.longpaths=true',
        'status',
        '--porcelain',
        '--untracked-files=normal',
        '--ignore-submodules=none',
    ]);
    return out?.split('\n').filter(line => line !== '').length;
}

/** Recursively hashes and records mtimeNs of every `.git` index file under `root` (including `.git/modules/**` and embedded repos). */
function snapshotAllIndexes(root: string): Record<string, string> {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
            const p = join(dir, ent.name);
            if (ent.isDirectory()) walk(p);
            else if (ent.name === 'index' && p.includes('.git')) found.push(p);
        }
    };
    walk(root);
    return Object.fromEntries(
        found.sort().map(p => {
            const st = statSync(p, { bigint: true });
            const hash = createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16);
            return [p.slice(root.length + 1), `${hash}:${st.mtimeNs}`];
        })
    );
}

describe('private index copy', () => {
    test('never writes to a user repository, real index, or git config even when read-only', async () => {
        const priv = tempDir('priv-idx');
        setPrivateIndexDir(priv);
        const repo = makeRepo(tempDir('repo'));
        writeFileSync(join(repo, 'untracked.txt'), 'hello\n');
        const indexStatBefore = statSync(join(repo, '.git/index'), { bigint: true });

        chmodSync(join(repo, '.git'), 0o555);
        chmodSync(repo, 0o555);
        try {
            const first = await countChanges(repo);
            const second = await countChanges(repo);
            const status = await placeStatus(placeOf(repo));
            expect(first).toBe(1);
            expect(second).toBe(1);
            expect(status.isRepository && status.entries).toEqual([{ path: 'untracked.txt', untracked: true }]);
        } finally {
            chmodSync(repo, 0o755);
            chmodSync(join(repo, '.git'), 0o755);
        }

        const indexStatAfter = statSync(join(repo, '.git/index'), { bigint: true });
        expect(indexStatAfter.ino).toBe(indexStatBefore.ino);
        expect(indexStatAfter.mtimeNs).toBe(indexStatBefore.mtimeNs);
        expect(indexStatAfter.size).toBe(indexStatBefore.size);
        expect(readdirSync(priv).some(file => file.endsWith('.index'))).toBe(true);
    });

    test('replaces the private index copy whenever the real index changes (stage, unstage, commit, edit)', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        expect(await countChanges(repo)).toBe(0);

        // Create and stage a file -> real index changes.
        writeFileSync(join(repo, 'new.txt'), 'one\n');
        expect(await countChanges(repo)).toBe(1);
        git(repo, 'add', 'new.txt');
        const stagedStatus = await placeStatus(placeOf(repo));
        expect(stagedStatus.isRepository && stagedStatus.entries).toEqual([{ path: 'new.txt', staged: 'added' }]);

        // Modify after staging -> both staged and unstaged.
        writeFileSync(join(repo, 'new.txt'), 'two\n');
        const bothStatus = await placeStatus(placeOf(repo));
        expect(bothStatus.isRepository && bothStatus.entries).toEqual([
            { path: 'new.txt', staged: 'added', unstaged: 'modified' },
        ]);

        // Commit -> clean again.
        git(repo, 'add', 'new.txt');
        git(repo, 'commit', '-m', 'add new');
        expect(await countChanges(repo)).toBe(0);
        const cleanStatus = await placeStatus(placeOf(repo));
        expect(cleanStatus.isRepository && cleanStatus.entries).toEqual([]);
    });

    test('preserves racy same-second edits after git add by preserving index mtime', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        const file = join(repo, 'racy.txt');
        writeFileSync(file, 'aaaa\n');
        git(repo, 'add', 'racy.txt');
        git(repo, 'commit', '-m', 'add racy');

        // Overwrite with same byte length in the same second right after staging.
        writeFileSync(file, 'bbbb\n');
        git(repo, 'add', 'racy.txt');
        writeFileSync(file, 'cccc\n');

        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        const status = await placeStatus(placeOf(repo));
        expect(status.isRepository && status.entries).toEqual([
            { path: 'racy.txt', staged: 'modified', unstaged: 'modified' },
        ]);
    });

    test('handles split index without writing sharedindex files into the user repository', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        git(repo, 'config', 'core.splitIndex', 'true');
        git(repo, 'config', 'splitIndex.maxPercentChange', '1');
        git(repo, 'update-index', '--split-index');
        writeFileSync(join(repo, 'staged.txt'), 'staged\n');
        git(repo, 'add', 'staged.txt');
        writeFileSync(join(repo, 'extra.txt'), 'extra\n');

        const gitFilesBefore = readdirSync(join(repo, '.git')).sort();
        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        expect(await countChanges(repo)).toBe(2);
        const status = await placeStatus(placeOf(repo));
        expect(status.isRepository && status.entries).toEqual([
            { path: 'staged.txt', staged: 'added' },
            { path: 'extra.txt', untracked: true },
        ]);
        const gitFilesAfter = readdirSync(join(repo, '.git')).sort();
        expect(gitFilesAfter).toEqual(gitFilesBefore);
    });

    test('puts no shared index in the repository when split indexes are on and its index is still an ordinary one', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        git(repo, 'config', 'core.splitIndex', 'true');
        writeFileSync(join(repo, 'extra.txt'), 'extra\n');

        const before = readdirSync(join(repo, '.git')).sort();
        expect(before.some(name => name.startsWith('sharedindex.'))).toBe(false);
        expect(await countChanges(repo)).toBe(1);
        await placeStatus(placeOf(repo));
        expect(readdirSync(join(repo, '.git')).sort()).toEqual(before);
    });

    test('never writes a copy that has a repository inside, whenever the index gets it', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        const index = join(repo, '.git/index');
        // Enough files for a look at the index to take a while.
        for (let n = 0; n < 3000; n++) writeFileSync(join(repo, `file-${n}.txt`), '');
        git(repo, 'add', '.');
        const plain = readFileSync(index);
        makeRepo(repo, 'inner');
        git(repo, '-c', 'advice.addEmbeddedRepo=false', 'add', 'inner');
        const withInner = readFileSync(index);
        const swap = (bytes: Buffer) => {
            writeFileSync(`${index}.next`, bytes);
            renameSync(`${index}.next`, index);
        };

        for (let round = 0; round < 240; round++) {
            swap(plain);
            const first = acquirePrivateIndex(repo);
            // The index changes a little later in each round, so it changes at every step of the first read.
            const at = performance.now() + (round % 60) * 0.03;
            while (performance.now() < at) await new Promise(resolve => setImmediate(resolve));
            swap(withInner);
            const leases = await Promise.all([first, acquirePrivateIndex(repo)]);

            for (const lease of leases) {
                if (!lease) continue;
                const hasInner = readFileSync(lease.env.GIT_INDEX_FILE!).includes(Buffer.from([0, 0, 0xe0, 0]));
                if (hasInner) expect(lease.env.GIT_OPTIONAL_LOCKS).toBe('0');
            }
            for (const lease of leases) lease?.release();
        }
    });

    test('asks the real index when the copy goes away under a read, and never takes every file for a change', async () => {
        const priv = tempDir('priv-idx');
        setPrivateIndexDir(priv);
        const repo = makeRepo(tempDir('repo'));
        const bin = tempDir('git-that-loses-the-copy');
        writeFileSync(
            join(bin, 'git'),
            `#!/bin/sh\n[ -n "$GIT_INDEX_FILE" ] && rm -f "$GIT_INDEX_FILE"\nexec '${REAL_GIT}' "$@"\n`
        );
        chmodSync(join(bin, 'git'), 0o755);

        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path}`;
        try {
            expect(await countChanges(repo)).toBe(0);
            const status = await placeStatus(placeOf(repo));
            expect(status.isRepository && status.entries).toEqual([]);
        } finally {
            process.env.PATH = path;
        }
    });

    test('handles sparse checkout and sparse index accurately including pattern updates', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        mkdirSync(join(repo, 'dirA'));
        mkdirSync(join(repo, 'dirB'));
        writeFileSync(join(repo, 'dirA/a.txt'), 'a1\n');
        writeFileSync(join(repo, 'dirB/b.txt'), 'b1\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'two dirs');

        git(repo, 'sparse-checkout', 'init', '--cone', '--sparse-index');
        git(repo, 'sparse-checkout', 'set', 'dirA');
        expect(await countChanges(repo)).toBe(0);

        writeFileSync(join(repo, 'dirA/a.txt'), 'a2\n');
        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        expect(await countChanges(repo)).toBe(1);

        git(repo, 'sparse-checkout', 'set', 'dirA', 'dirB');
        writeFileSync(join(repo, 'dirB/b.txt'), 'b2\n');
        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        expect(await countChanges(repo)).toBe(2);
    });

    test('handles submodules (clean, dirty tracked file, untracked file, new commit)', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const sub = makeRepo(tempDir('repo'));
        writeFileSync(join(sub, 's.txt'), 'v1\n');
        git(sub, 'add', 's.txt');
        git(sub, 'commit', '-m', 'sub v1');

        const sup = makeRepo(tempDir('repo'));
        git(sup, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub');
        git(sup, 'commit', '-m', 'add submodule');

        expect(await countChanges(sup)).toBe(0);

        // Dirty tracked file inside submodule.
        writeFileSync(join(sup, 'sub/s.txt'), 'dirty\n');
        expect(await countChanges(sup)).toBe(await baselineCount(sup));
        expect(await countChanges(sup)).toBe(1);

        // Restore tracked file and add untracked file inside submodule.
        writeFileSync(join(sup, 'sub/s.txt'), 'v1\n');
        writeFileSync(join(sup, 'sub/untracked.txt'), 'u\n');
        expect(await countChanges(sup)).toBe(await baselineCount(sup));
        expect(await countChanges(sup)).toBe(1);

        // Clean untracked and make a new commit inside submodule.
        rmSync(join(sup, 'sub/untracked.txt'));
        writeFileSync(join(sup, 'sub/s.txt'), 'v2\n');
        git(join(sup, 'sub'), 'add', 's.txt');
        git(join(sup, 'sub'), 'commit', '-m', 'sub v2');
        expect(await countChanges(sup)).toBe(await baselineCount(sup));
        expect(await countChanges(sup)).toBe(1);
    });

    test('never modifies any index under .git, nested submodules, or gitlinks without .gitmodules in countChanges and placeStatus', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const leaf = makeRepo(tempDir('leaf'));
        writeFileSync(join(leaf, 'l1.txt'), 'leaf\n');
        git(leaf, 'add', 'l1.txt');
        git(leaf, 'commit', '-m', 'leaf');

        const mid = makeRepo(tempDir('mid'));
        writeFileSync(join(mid, 'm1.txt'), 'mid\n');
        git(mid, 'add', 'm1.txt');
        git(mid, '-c', 'protocol.file.allow=always', 'submodule', 'add', leaf, 'leaf');
        git(mid, 'commit', '-m', 'mid with leaf');

        const orphanSrc = makeRepo(tempDir('orphan-src'));
        writeFileSync(join(orphanSrc, 'o1.txt'), 'orphan\n');
        git(orphanSrc, 'add', 'o1.txt');
        git(orphanSrc, 'commit', '-m', 'orphan');
        const orphanOid = git(orphanSrc, 'rev-parse', 'HEAD');

        const app = makeRepo(tempDir('app'));
        git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', mid, 'mid');
        git(app, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
        // Add an embedded git repository tracked as a 160000 gitlink with NO .gitmodules entry.
        git(app, 'clone', '-q', orphanSrc, 'orphan');
        git(app, 'update-index', '--add', '--cacheinfo', `160000,${orphanOid},orphan`);
        git(app, 'commit', '-m', 'app with nested submodule and orphan gitlink');

        // Bump tracked file mtimes forward by 5s so every submodule/gitlink index has stale stat info
        // (git status would rewrite those real indexes if GIT_OPTIONAL_LOCKS=1 leaked into them).
        const future = new Date(Date.now() + 5000);
        utimesSync(join(app, 'mid/m1.txt'), future, future);
        utimesSync(join(app, 'mid/leaf/l1.txt'), future, future);
        utimesSync(join(app, 'orphan/o1.txt'), future, future);

        const indexesBefore = snapshotAllIndexes(app);
        expect(Object.keys(indexesBefore)).toEqual([
            '.git/index',
            '.git/modules/mid/index',
            '.git/modules/mid/modules/leaf/index',
            'orphan/.git/index',
        ]);

        // Clean check: both countChanges and placeStatus must match baseline and leave every index untouched.
        expect(await countChanges(app)).toBe(0);
        expect(await countChanges(app)).toBe(await baselineCount(app));
        const cleanStatus = await placeStatus(placeOf(app));
        expect(cleanStatus.isRepository && cleanStatus.entries).toEqual([]);
        expect(snapshotAllIndexes(app)).toEqual(indexesBefore);

        // Dirty inside nested leaf submodule and orphan gitlink: both must be detected while every real index stays untouched.
        writeFileSync(join(app, 'mid/leaf/l1.txt'), 'dirty leaf\n');
        writeFileSync(join(app, 'orphan/o1.txt'), 'dirty orphan\n');
        expect(await countChanges(app)).toBe(2);
        expect(await countChanges(app)).toBe(await baselineCount(app));
        const dirtyStatus = await placeStatus(placeOf(app));
        expect(dirtyStatus.isRepository && dirtyStatus.entries.map(e => e.path).sort()).toEqual(['mid', 'orphan']);
        expect(snapshotAllIndexes(app)).toEqual(indexesBefore);
    });

    test('handles intent-to-add (git add -N) and subsequent edits', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        writeFileSync(join(repo, 'ita.txt'), 'initial\n');
        git(repo, 'add', '-N', 'ita.txt');

        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        expect(await countChanges(repo)).toBe(1);
        const first = await placeStatus(placeOf(repo));
        expect(first.isRepository && first.entries).toEqual([{ path: 'ita.txt', unstaged: 'added' }]);

        writeFileSync(join(repo, 'ita.txt'), 'updated\n');
        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        const second = await placeStatus(placeOf(repo));
        expect(second.isRepository && second.entries).toEqual([{ path: 'ita.txt', unstaged: 'added' }]);
    });

    test('handles merge conflicts identically to the real index', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        writeFileSync(join(repo, 'conflict.txt'), 'base\n');
        git(repo, 'add', 'conflict.txt');
        git(repo, 'commit', '-m', 'base');
        git(repo, 'checkout', '-q', '-b', 'side');
        writeFileSync(join(repo, 'conflict.txt'), 'side\n');
        git(repo, 'commit', '-am', 'side');
        git(repo, 'checkout', '-q', '-');
        writeFileSync(join(repo, 'conflict.txt'), 'main\n');
        git(repo, 'commit', '-am', 'main');
        try {
            git(repo, 'merge', 'side');
        } catch {
            // Expected merge conflict.
        }

        expect(await countChanges(repo)).toBe(await baselineCount(repo));
        expect(await countChanges(repo)).toBe(1);
        const status = await placeStatus(placeOf(repo));
        expect(status.isRepository && status.merging).toMatchObject({ conflicts: 1 });
        expect(status.isRepository && status.entries).toEqual([{ path: 'conflict.txt', unstaged: 'conflicted' }]);
    });

    test('placeStatus expands untracked directories and nested repos identically to --untracked-files=all', async () => {
        setPrivateIndexDir(tempDir('priv-idx'));
        const repo = makeRepo(tempDir('repo'));
        writeFileSync(join(repo, '.gitignore'), '*.log\n');
        git(repo, 'add', '.gitignore');
        git(repo, 'commit', '-m', 'ignore logs');

        mkdirSync(join(repo, 'a_dir/sub'), { recursive: true });
        writeFileSync(join(repo, 'a_dir/one.txt'), '1\n');
        writeFileSync(join(repo, 'a_dir/sub/two.txt'), '2\n');
        writeFileSync(join(repo, 'a_dir/ignored.log'), 'skip\n');
        writeFileSync(join(repo, 'm_file.txt'), 'm\n');
        mkdirSync(join(repo, 'z_dir'), { recursive: true });
        writeFileSync(join(repo, 'z_dir/three.txt'), '3\n');

        const nested = join(repo, 'nested_repo');
        mkdirSync(nested);
        git(nested, 'init', '-q');
        writeFileSync(join(nested, 'inside.txt'), 'in\n');

        const status = await placeStatus(placeOf(repo));
        expect(status.isRepository && status.entries).toEqual([
            { path: 'a_dir/one.txt', untracked: true },
            { path: 'a_dir/sub/two.txt', untracked: true },
            { path: 'm_file.txt', untracked: true },
            { path: 'nested_repo/', untracked: true },
            { path: 'z_dir/three.txt', untracked: true },
        ]);
    });

    test('placeStatus lists the files of new folders whose names are patterns to git', async () => {
        const repo = makeRepo(tempDir('git-index-names'), 'app');

        for (const folder of [':x', '[ab]', 'a']) {
            mkdirSync(join(repo, folder));
            writeFileSync(join(repo, folder, 'new.txt'), '1');
        }

        const status = await placeStatus(placeOf(repo));

        expect(status.isRepository && status.entries.map(entry => entry.path).sort()).toEqual([
            ':x/new.txt',
            '[ab]/new.txt',
            'a/new.txt',
        ]);
    });

    test('names the branch of a repository that keeps its refs in a reftable', async () => {
        const repo = join(tempDir('git-index-reftable'), 'app');
        mkdirSync(repo);
        git(repo, 'init', '-q', '-b', 'trunk', '--ref-format=reftable');

        expect(await folderHead(repo)).toEqual({ branch: 'trunk' });
    });

    test('names the branch of a repository whose HEAD is a link to it', async () => {
        const repo = makeRepo(tempDir('repo'));
        const head = join(repo, '.git/HEAD');
        renameSync(head, `${head}.old`);
        symlinkSync('refs/heads/main', head);

        expect(await readHeadFast(repo)).toBeUndefined();
        expect(await folderHead(repo)).toEqual({ branch: 'main' });
    });

    test('cleans up stale private lock and recovers if a private index is corrupted', async () => {
        const priv = tempDir('priv-idx');
        setPrivateIndexDir(priv);
        const repo = makeRepo(tempDir('repo'));
        writeFileSync(join(repo, 'x.txt'), 'x\n');

        const lease = await acquirePrivateIndex(repo);
        expect(lease).toBeDefined();
        const privPath = lease!.env.GIT_INDEX_FILE!;
        lease!.release(false);

        // Corrupt the private copy: countChanges must invalidate and recover seamlessly.
        writeFileSync(privPath, 'not a valid git index');
        expect(await countChanges(repo)).toBe(1);
    });
});
