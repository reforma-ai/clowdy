import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CHECKOUT_REASONS, fetchCheckout, moveToCheckout, standOnCheckout } from '../src/automations/checkout';
import { openDatabase } from '../src/db/connection';
import { AgentGit } from '../src/git/agentGit';
import { GitRemote } from '../src/git/remote';
import { Store } from '../src/store';
import { cleanTempDirs, git, tempDir } from './helpers';

import type { AutomationCheckout } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';

afterAll(cleanTempDirs);

const BRANCH = 'max/auto-1';
let origin: string;
let root: string;
let worktree: string;
/** Somebody else with the repository. */
let other: string;
let first: AutomationCheckout;

const head = (folder: string) => git(folder, 'rev-parse', 'HEAD');
const commit = (folder: string, file: string, text = file) => {
    writeFileSync(join(folder, file), text);
    git(folder, 'add', '.');
    git(folder, 'commit', '-qm', `Add ${file}`);
    return head(folder);
};
const ofOrigin = (ref: string) => git(origin, 'rev-parse', ref);
/** Somebody brings the pull request to what they have. */
const push = (...args: string[]) => {
    git(other, 'push', '-q', ...args, 'origin', 'HEAD:refs/heads/fix', 'HEAD:refs/pull/12/head');
    return { ...first, commit: head(other) };
};
const fetch = (checkout: AutomationCheckout) => fetchCheckout(root, checkout, undefined, new AbortController().signal);
const move = async (checkout: AutomationCheckout) => {
    await fetch(checkout);
    await moveToCheckout(root, worktree, BRANCH, checkout);
};

/** What the wrapper of the agent's `git` does with a command. */
const agent = (...args: string[]) => {
    const db = openDatabase(join(tempDir('checkout-store'), 'state.sqlite'));
    const remote = new GitRemote({ store: new Store(db) });
    const carrier = new AgentGit({
        network: { route: async () => undefined },
        modes: { read: () => 'native' },
        remote,
    });
    const place: Place = { folder: { id: 'fld_1', path: root }, path: worktree };
    return carrier.carry({ args, cwd: worktree }, () => place).finally(() => db.close());
};

beforeEach(async () => {
    origin = tempDir('checkout-origin');
    git(origin, 'init', '-q', '--bare', '-b', 'main');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    other = join(tempDir('checkout-other'), 'app');
    git(origin, 'clone', '-q', origin, other);
    git(other, 'switch', '-q', '-c', 'main');
    commit(other, 'base.txt');
    git(other, 'push', '-q', '-u', 'origin', 'main');
    root = join(tempDir('checkout-root'), 'app');
    git(origin, 'clone', '-q', origin, root);
    git(other, 'switch', '-q', '-c', 'fix');
    commit(other, 'fix.txt');
    first = { ref: 'refs/pull/12/head', commit: head(other), base: 'main', branch: 'fix' };
    push();
    await fetch(first);
    worktree = join(tempDir('checkout-worktree'), 'app');
    git(root, 'worktree', 'add', '-q', '-b', BRANCH, worktree, first.commit);
    await standOnCheckout(worktree, BRANCH, first);
});

describe('the code of a pull request', () => {
    test('is in the repository under a ref of its own, at the exact commit', async () => {
        push();
        const later = commit(other, 'later.txt');
        push();

        // The event was about the commit before that.
        await fetch(first);

        expect(git(root, 'rev-parse', 'refs/clowdy/pull/12/head')).toBe(first.commit);
        await fetch({ ...first, commit: later });
        expect(git(root, 'rev-parse', 'refs/clowdy/pull/12/head')).toBe(later);
    });

    test('ends the run when the commit is nowhere', async () => {
        const gone = { ...first, commit: 'c'.repeat(40) };

        await expect(fetch(gone)).rejects.toThrow(CHECKOUT_REASONS.gone);
    });
});

describe('a worktree of a pull request', () => {
    test('goes to the newest commit, also after a forced push', async () => {
        commit(other, 'more.txt');
        await move(push());
        expect(head(worktree)).toBe(head(other));

        git(other, 'reset', '-q', '--hard', 'main');
        commit(other, 'rewritten.txt');
        await move(push('--force'));

        expect(head(worktree)).toBe(head(other));
        expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
        expect(existsSync(join(worktree, 'fix.txt'))).toBe(false);
    });

    test('goes on after its own push was replaced by somebody', async () => {
        commit(worktree, 'agent.txt');
        expect(await agent('push')).toMatchObject({ carried: true });
        git(other, 'commit', '-q', '--amend', '-m', 'Rewritten');

        await move(push('--force'));

        expect(head(worktree)).toBe(head(other));
    });

    test('keeps commits that nobody has yet, on top of the commit they stand on', async () => {
        const own = commit(worktree, 'agent.txt');

        await move(first);

        expect(head(worktree)).toBe(own);
    });

    test('loses no commit and no change that is in the way', async () => {
        const own = commit(worktree, 'agent.txt');
        commit(other, 'more.txt');
        const next = push();
        await expect(move(next)).rejects.toThrow(CHECKOUT_REASONS.ahead);
        expect(head(worktree)).toBe(own);

        git(worktree, 'reset', '-q', '--hard', first.commit);
        writeFileSync(join(worktree, 'fix.txt'), 'half done');
        await expect(move(next)).rejects.toThrow(CHECKOUT_REASONS.changed);
        expect(git(worktree, 'diff', '--name-only')).toBe('fix.txt');

        git(worktree, 'checkout', '-q', '--', '.');
        writeFileSync(join(worktree, 'more.txt'), 'notes of the agent');
        await expect(move(next)).rejects.toThrow(CHECKOUT_REASONS.blocked);
        expect(head(worktree)).toBe(first.commit);
    });

    test('keeps a file that git ignores when the new commit has one of that name', async () => {
        writeFileSync(join(root, '.git/info/exclude'), '.env\n');
        writeFileSync(join(worktree, '.env'), 'the keys of this device');
        writeFileSync(join(other, '.env'), 'theirs');
        git(other, 'add', '-f', '.env');
        git(other, 'commit', '-qm', 'Add .env');

        await expect(move(push())).rejects.toThrow(CHECKOUT_REASONS.blocked);

        expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('the keys of this device');
        expect(head(worktree)).toBe(first.commit);
    });

    test('comes back from a branch the agent made for itself, which stays', async () => {
        git(worktree, 'switch', '-q', '-c', 'own');
        const own = commit(worktree, 'own.txt');
        commit(other, 'more.txt');

        await move(push());

        expect(head(worktree)).toBe(head(other));
        expect(git(root, 'rev-parse', 'own')).toBe(own);
    });

    test('that somebody removed has its branch brought along', async () => {
        rmSync(worktree, { recursive: true });
        commit(other, 'more.txt');

        await move(push());

        expect(git(root, 'rev-parse', BRANCH)).toBe(head(other));
    });
});

describe('a push from the worktree of a pull request', () => {
    test('goes to its branch, and a pull takes from there', async () => {
        const own = commit(worktree, 'agent.txt');

        expect(await agent('push')).toEqual({
            carried: true,
            message: 'Pushed to fix, the branch of the pull request',
        });

        expect(ofOrigin('refs/heads/fix')).toBe(own);
        expect(git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe('fix\nmain');
        git(other, 'pull', '-q', 'origin', 'fix');
        commit(other, 'theirs.txt');
        push();
        git(worktree, 'pull', '-q');
        expect(head(worktree)).toBe(head(other));
    });

    test.each<string[]>([
        ['push', '--force'],
        ['push', '-f', 'origin', 'HEAD:fix'],
        ['push', '--force-with-lease', 'origin', BRANCH],
        ['push', 'origin', '+HEAD:fix'],
    ])('is never by force: git %s %s %s %s', async (...args) => {
        git(worktree, 'commit', '-q', '--amend', '-m', 'Rewritten');

        await expect(agent(...args.filter(word => word !== undefined))).rejects.toThrow('never by force');
        await expect(agent('push')).rejects.toThrow();

        expect(ofOrigin('refs/heads/fix')).toBe(first.commit);
    });

    test('is the agent’s own business on a branch of its own', async () => {
        git(worktree, 'switch', '-q', '-c', 'own');

        expect(await agent('push', '-u', 'origin', 'own')).toEqual({ carried: false });
    });

    test('has nowhere to go when the pull request takes none', async () => {
        const { branch: _, ...closed } = first;
        await move(closed);
        commit(worktree, 'agent.txt');

        expect(await agent('push')).toEqual({ carried: false });
    });
});
