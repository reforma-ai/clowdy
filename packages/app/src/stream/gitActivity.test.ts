import { describe, expect, it } from 'vitest';

import { gitCommand } from './gitActivity';

describe('gitCommand', () => {
    it.each([
        ['git status', 'Git status', 'status', undefined],
        ['git diff --staged', 'Git diff', 'diff', undefined],
        ['git commit -m "feat: add card"', 'Git commit', 'commit', undefined],
        ['git push -u origin feat/cards', 'Git push', 'push', undefined],
        ['git pull --rebase', 'Git pull', 'pull', undefined],
        ['git fetch origin', 'Git fetch', 'fetch', undefined],
        ['git log -n 10 --oneline', 'Git log', 'log', undefined],
        ['git show abc1234', 'Git show', 'show', 'abc1234'],
        ['git branch', 'Git branch', 'branch', undefined],
        ['git branch -d old-branch', 'Git branch', 'branch-delete', 'old-branch'],
        ['git checkout next', 'Git checkout', 'branch', 'next'],
        ['git checkout -b feat/new-ui', 'Git checkout', 'branch-add', 'feat/new-ui'],
        ['git switch -c feat/new-ui', 'Git switch', 'branch-add', 'feat/new-ui'],
        ['git merge next', 'Git merge', 'merge', 'next'],
        ['git merge --abort', 'Git merge', 'merge-cancel', undefined],
        ['git rebase origin/main', 'Git rebase', 'rebase', 'origin/main'],
        ['git rebase --abort', 'Git rebase', 'merge-cancel', undefined],
        ['git cherry-pick abc1234', 'Git cherry-pick', 'cherry-pick', 'abc1234'],
        ['git cherry-pick --abort', 'Git cherry-pick', 'merge-cancel', undefined],
        ['git stash', 'Git stash', 'stash', undefined],
        ['git stash pop', 'Git stash pop', 'stash', undefined],
        ['git reset --soft HEAD~1', 'Git reset', 'reset', undefined],
        ['git revert abc1234', 'Git revert', 'revert', undefined],
        ['git restore src/a.ts', 'Git restore', 'restore', undefined],
        ['git add src/a.ts', 'Git add', 'add', undefined],
        ['git rm old.ts', 'Git rm', 'rm', undefined],
        ['git mv a.ts b.ts', 'Git mv', 'mv', undefined],
        ['git clean -fd', 'Git clean', 'clean', undefined],
        ['git tag v1.2.0', 'Git tag', 'tag', 'v1.2.0'],
        ['git tag -l "v*"', 'Git tag', 'tag', undefined],
        ['git worktree add ../wt', 'Git worktree add', 'worktree', undefined],
        ['git clone https://github.com/org/repo.git', 'Git clone', 'clone', undefined],
        ['git init', 'Git init', 'clone', undefined],
        ['git remote -v', 'Git remote', 'remote', undefined],
        ['git remote add origin https://example.com/r.git', 'Git remote add', 'remote', undefined],
        ['git blame src/a.ts', 'Git blame', 'search', undefined],
        ['git grep describeTool', 'Git grep', 'search', undefined],
        ['git bisect start', 'Git bisect start', 'bisect', undefined],
        ['git submodule update --init', 'Git submodule update', 'submodule', undefined],
        ['git rev-parse --show-toplevel', 'Git rev-parse', 'status', undefined],
    ])('recognizes %s as %s (%s)', (command, title, icon, target) => {
        expect(gitCommand('Bash', { command })).toMatchObject({ title, icon, target });
    });

    it('recognizes rtk, explicit paths, shell wrappers, vectors, and global git flags', () => {
        expect(gitCommand('Bash', { command: 'rtk git status --short' })).toMatchObject({
            title: 'Git status',
            icon: 'status',
        });
        expect(gitCommand('run_command', { CommandLine: '/opt/homebrew/bin/rtk git diff' })).toMatchObject({
            title: 'Git diff',
            icon: 'diff',
        });
        expect(gitCommand('Bash', { command: '/usr/bin/git -C /work/repo --no-pager log -n 5' })).toMatchObject({
            title: 'Git log',
            icon: 'log',
        });
        expect(gitCommand('Bash', { command: 'git -c core.quotepath=false status' })).toMatchObject({
            title: 'Git status',
            icon: 'status',
        });
        expect(gitCommand('exec_command', { command: "/bin/zsh -lc 'git switch main'" })).toMatchObject({
            title: 'Git switch',
            icon: 'branch',
            target: 'main',
        });
        expect(gitCommand('exec_command', { cmd: ['rtk', 'git', 'push', 'origin', 'main'] })).toMatchObject({
            title: 'Git push',
            icon: 'push',
        });
    });

    it('supports multiline commit messages and heredocs without accepting arbitrary compounds', () => {
        expect(
            gitCommand('Bash', {
                command:
                    'git commit -m "feat(stream): render git tools\n\nCo-Authored-By: Clowdy <noreply@clowdy.app>"',
            })
        ).toMatchObject({ title: 'Git commit', icon: 'commit' });

        expect(
            gitCommand('Bash', {
                command: "git commit -F - <<'EOF'\nfeat: add git cards\nEOF",
            })
        ).toMatchObject({ title: 'Git commit', icon: 'commit' });

        expect(
            gitCommand('Bash', {
                command:
                    'git commit -m "$(cat <<\'EOF\'\nfeat: add git cards\n\nCo-Authored-By: Clowdy <noreply@clowdy.app>\nEOF\n)"',
            })
        ).toMatchObject({ title: 'Git commit', icon: 'commit' });
    });

    it('omits target chip for pathspecs, multi-arg refs, and long targets, and ignores flags after --', () => {
        expect(gitCommand('Bash', { command: 'git checkout -- src/a.ts' })?.target).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git checkout -- -b' })).toMatchObject({
            title: 'Git checkout',
            icon: 'branch',
            target: undefined,
        });
        expect(gitCommand('Bash', { command: 'git branch -m old new' })?.target).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git branch -M main' })?.target).toBe('main');
        expect(gitCommand('Bash', { command: 'git show HEAD^' })).toMatchObject({
            title: 'Git show',
            icon: 'show',
            target: 'HEAD^',
        });
        expect(gitCommand('Bash', { command: `git switch ${'a'.repeat(50)}` })?.target).toBeUndefined();
    });

    it('leaves non-git, bare git, compound, redirected, and expanding commands as standard bash', () => {
        expect(gitCommand('Bash', { command: 'git' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git --version' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git -C /work/repo' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'gitk' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'rtk ls' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'clowdy git pr-attribution' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git add . && git commit -m "hi"' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git log | head -n 5' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git diff > patch.diff' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git add .\ngit commit -m "hi"' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'rtk\ngit status' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git commit -m "$MSG"' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git commit -m "$(evil)"' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git commit -m "$(cat <<EOF\n$(evil)\nEOF\n)"' })).toBeUndefined();
        expect(
            gitCommand('Bash', { command: 'git commit -m "$(cat <<\'EOF\'\nhi\nEOF\n)" && git push' })
        ).toBeUndefined();
        expect(gitCommand('Bash', { command: '/tmp/foo;echo/git status' })).toBeUndefined();
        expect(gitCommand('Bash', { command: 'git add ~/secret' })).toBeUndefined();
        expect(gitCommand('Read', { file_path: 'git status' })).toBeUndefined();
    });
});
