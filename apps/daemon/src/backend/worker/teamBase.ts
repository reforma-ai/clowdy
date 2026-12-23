import { inheritedEnv } from '../../process/env';
import { runProgram } from '../../process/run';
import { BackendError } from '../errors';

/** Local-only resolution after authenticated initial fetch; persist the immutable commit, never a remote ref requiring another fetch. */
export async function teamWorktreeBase(cwd: string, base?: string): Promise<string> {
    if (
        base !== undefined &&
        (typeof base !== 'string' ||
            !base ||
            base.length > 200 ||
            /[\s~^:?*[\\]/.test(base) ||
            base.startsWith('-') ||
            base.includes('..') ||
            base.includes('@{'))
    )
        throw new BackendError('invalid');
    const refs =
        base === undefined
            ? ['HEAD']
            : /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(base)
              ? [base]
              : [`refs/heads/${base}`, ...(base.startsWith('origin/') ? [`refs/remotes/${base}`] : [])];
    for (const ref of refs) {
        const result = await runProgram('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
            cwd,
            env: inheritedEnv(),
            timeoutMs: 10_000,
            maxChars: 1024,
            untilGone: true,
        });
        const commit = result.stdout.trim();
        if (result.code === 0 && !result.error && /^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(commit)) return commit;
    }
    throw new BackendError('forbidden', 'The worktree base is unavailable after scoped fetch');
}
