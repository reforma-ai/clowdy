import { isAbsolute, join } from 'node:path';

export interface GitCommitInvocation {
    isCommit: boolean;
    skip: boolean;
    cwd: string;
}

const VALUE_FLAGS = new Set(['-c', '--namespace', '--super-prefix', '--config-env', '--exec-path']);

const SKIP_COMMIT_FLAGS = new Set(['--dry-run', '--short', '--porcelain', '--long', '--branch', '-h', '--help']);

function resolvePath(base: string, next: string): string {
    return isAbsolute(next) ? next : join(base, next);
}

/**
 * Parses raw `git` CLI arguments to detect `git commit` invocations safely on Windows and POSIX,
 * preserving `-C` / `--work-tree` directory targeting and skipping non-committing or `--git-dir` calls.
 */
export function parseGitCommitInvocation(
    argv: readonly string[],
    initialCwd = '.',
    env: Record<string, string | undefined> = {}
): GitCommitInvocation {
    let cwd = initialCwd;
    let subcmd = '';
    let skip = false;
    let customGitDir = Boolean(env.GIT_DIR);
    let hasWorkTree = Boolean(env.GIT_WORK_TREE);
    let expect: 'none' | 'cwd' | 'work-tree' | 'git-dir' | 'skip-value' = 'none';

    for (const arg of argv) {
        if (expect === 'cwd') {
            cwd = resolvePath(cwd, arg);
            expect = 'none';
            continue;
        }
        if (expect === 'work-tree') {
            cwd = resolvePath(cwd, arg);
            hasWorkTree = true;
            expect = 'none';
            continue;
        }
        if (expect === 'git-dir') {
            customGitDir = true;
            expect = 'none';
            continue;
        }
        if (expect === 'skip-value') {
            expect = 'none';
            continue;
        }

        if (!subcmd) {
            if (arg === '-C') {
                expect = 'cwd';
            } else if (arg.startsWith('-C') && arg.length > 2) {
                cwd = resolvePath(cwd, arg.slice(2));
            } else if (arg === '--work-tree') {
                expect = 'work-tree';
            } else if (arg.startsWith('--work-tree=')) {
                cwd = resolvePath(cwd, arg.slice('--work-tree='.length));
                hasWorkTree = true;
            } else if (arg === '--git-dir') {
                expect = 'git-dir';
            } else if (arg.startsWith('--git-dir=')) {
                customGitDir = true;
            } else if (VALUE_FLAGS.has(arg)) {
                expect = 'skip-value';
            } else if (arg === '--') {
                break;
            } else if (arg.startsWith('-')) {
                // Other standalone or `=` global flags (`--no-pager`, `-c k=v`, `--exec-path=...`)
            } else {
                subcmd = arg;
            }
        } else if (SKIP_COMMIT_FLAGS.has(arg)) {
            skip = true;
        }
    }

    if (customGitDir && !hasWorkTree) {
        skip = true;
    }

    return {
        isCommit: subcmd === 'commit',
        skip,
        cwd,
    };
}
