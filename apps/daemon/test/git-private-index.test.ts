import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { gitOutput } from '../src/domain/git';
import { acquirePrivateIndex, resetPrivateIndexes, setPrivateIndexDir } from '../src/git/privateIndex';
import { countChanges } from '../src/git/state';
import { placeStatus } from '../src/git/status';
import { cleanTempDirs, git, makeRepo, tempDir } from './helpers';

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
