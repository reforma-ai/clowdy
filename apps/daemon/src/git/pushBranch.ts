import { gitAnswer, gitRead } from '../domain/git';

const keyOf = (branch: string) => `branch.${branch}.clowdypush`;

/** The newest commit of a worktree that `origin` has had. It belongs to the worktree and goes with it. */
const PUSHED = 'refs/worktree/clowdy-pushed';

/** The branch of `origin` that a local branch goes to under another name. Only Clowdy marks one, for the worktree of a pull request. */
export const pushBranchOf = (folder: string, branch: string): Promise<string | undefined> =>
    gitAnswer(folder, ['config', '--local', '--get', keyOf(branch)]);

/** Marks a branch, or takes the mark from it. What it tracks goes with the mark, so a plain `git pull` takes from where `git push` goes. */
export async function setPushBranch(folder: string, branch: string, destination: string | undefined): Promise<void> {
    if (destination === undefined) {
        if ((await pushBranchOf(folder, branch)) === undefined) return;
        for (const key of [keyOf(branch), `branch.${branch}.merge`, `branch.${branch}.remote`])
            await gitRead(folder, ['config', '--local', '--unset-all', key]);
        return;
    }
    for (const [key, value] of [
        [`branch.${branch}.remote`, 'origin'],
        [`branch.${branch}.merge`, `refs/heads/${destination}`],
        [keyOf(branch), destination],
    ] as const) {
        const written = await gitRead(folder, ['config', '--local', '--replace-all', key, value]);
        if (!written.ok) throw new Error(`git did not write ${key}`);
    }
}

export const rememberPushed = (worktree: string, commit: string) => gitRead(worktree, ['update-ref', PUSHED, commit]);

export const lastPushed = (worktree: string): Promise<string | undefined> =>
    gitAnswer(worktree, ['rev-parse', '--verify', '--quiet', `${PUSHED}^{commit}`]);
