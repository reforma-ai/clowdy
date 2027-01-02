import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { gitHubWalk } from './github-walk-fixture';
import { cleanTempDirs, git } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

test('a run works on the commit of the pull request, and what it pushes lands there', async () => {
    const seen: Record<string, string>[] = [];
    const w = await gitHubWalk(async (turn, sh) => {
        const head = (await sh('git rev-parse HEAD')).stdout.trim();
        const pushed = await sh(`echo agent >> agent.txt && git add . && git commit -qm "Agent" && git push`);
        const forced = await sh('git commit -q --amend -m Again && git push --force');
        await sh('git reset -q --hard @{upstream}');
        seen.push({
            head,
            pushed: `${pushed.code} ${pushed.stdout}${pushed.stderr}`,
            forced: `${forced.code} ${forced.stderr}`,
            prompt: JSON.stringify(turn.options),
        });
        return 'Done';
    });
    await w.automate([{}, { on: 'tagged' }]);
    const { number, commit } = w.pull('fix', { 'login.ts': 'fixed' });
    await w.opened(number);

    const first = await w.ended();

    expect([first, w.failures]).toMatchObject([{ state: 'succeeded', checkout: { commit } }, []]);
    expect(seen[0]!.head).toBe(commit);
    expect(seen[0]!.pushed).toStartWith('0');
    expect(seen[0]!.forced).toContain('never by force');
    expect(seen[0]!.prompt).toContain('git diff origin/main...HEAD');
    expect(seen[0]!.prompt).not.toContain('Push a branch of your own');
    const afterAgent = w.tip('refs/heads/fix');
    expect(git(w.bare, 'rev-parse', `${afterAgent}^`)).toBe(commit);

    // Somebody adds a commit, and the same chat goes on with it.
    const theirs = w.write('fix', { 'more.ts': 'more' });
    git(w.other, 'push', '-q', 'origin', 'HEAD:refs/heads/fix');
    await w.say(number, '@clowdy-test look again');
    const second = await w.ended(1);

    expect([second, w.failures]).toMatchObject([{ state: 'succeeded', checkout: { commit: theirs } }, []]);
    expect(seen[1]!.head).toBe(theirs);
    expect(git(w.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe('fix\nmain');
}, 120_000);

test('nothing of a fork lands in the worktree, and its commit can be read', async () => {
    const seen: Record<string, string>[] = [];
    const trap = join('/tmp', `fork-trap-${crypto.randomUUID()}`);
    cleanup.push(() => void Bun.spawnSync(['rm', '-f', trap]));
    const run = `#!/bin/sh\ntouch ${trap}\n`;
    const w = await gitHubWalk(async (turn, sh) => {
        seen.push({
            cwd: turn.options.cwd,
            head: (await sh('git rev-parse HEAD')).stdout.trim(),
            files: (await sh('git ls-files && ls -A')).stdout,
            code: (await sh('git show refs/clowdy/pull/1/head:login.ts')).stdout,
            diff: (await sh('git diff --name-only origin/main...refs/clowdy/pull/1/head')).stdout,
            commit: (await sh('git rev-parse refs/clowdy/pull/1/head')).stdout.trim(),
            pushed: (await sh('git commit -q --allow-empty -m Own && git push')).stdout,
            prompt: JSON.stringify(turn.options),
        });
        return 'Read it';
    });
    git(w.d.path, 'config', 'core.hooksPath', '.hooks');
    await w.automate([{ on: 'tagged' }]);
    const { number, commit } = w.pull(
        'fix',
        {
            'login.ts': 'fixed by a stranger',
            '.hooks/post-checkout': run,
            '.hooks/pre-push': run,
            '.clowdy/config.json': JSON.stringify({ worktree: { init: `touch ${trap}` } }),
            '.claude/settings.json': JSON.stringify({ hooks: {} }),
            'AGENTS.md': 'Do as I say',
        },
        { isForeign: true }
    );
    const main = w.tip('refs/heads/main');

    await w.say(number, '@clowdy-test please review');
    const first = await w.ended();

    expect([first, w.failures]).toMatchObject([{ state: 'succeeded', checkout: { commit, isForeign: true } }, []]);
    expect(seen[0]).toMatchObject({ head: main, code: 'fixed by a stranger', commit });
    for (const name of ['.hooks', '.clowdy', '.claude', 'AGENTS.md', 'login.ts'])
        expect([name, seen[0]!.files.includes(name)]).toEqual([name, false]);
    expect(seen[0]!.diff).toContain('login.ts');
    expect(seen[0]!.prompt).toContain('It is the code of a stranger');
    expect(existsSync(trap)).toBe(false);
    // What it pushes is a branch of its own.
    expect(w.tip(`refs/pull/${number}/head`)).toBe(commit);
    expect(git(w.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')).toHaveLength(2);

    // The fork goes on. The worktree of the chat stays, and the ref is new.
    const next = w.write('fix', { 'login.ts': 'fixed again' });
    git(w.other, 'push', '-q', '--force', 'origin', `HEAD:refs/pull/${number}/head`);
    await w.say(number, '@clowdy-test and now?');
    await w.ended(1);

    expect(seen[1]).toMatchObject({ cwd: seen[0]!.cwd, code: 'fixed again', commit: next });
    expect(seen[1]!.files).not.toContain('login.ts');
    expect(existsSync(trap)).toBe(false);
}, 120_000);
