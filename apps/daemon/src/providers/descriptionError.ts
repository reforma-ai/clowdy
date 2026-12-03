/*
 * Why a pull request description could not be written. A leaf, as `recipe.ts` is: the provider modules that write one (`claude/prRecipe.ts`, `pullRequestRecipe.ts`) throw it, and
 * `prDescription.ts`, which imports `builtin.ts`, re-exports it, so a provider module must not take it from there.
 */

export type PullRequestDescriptionFailure =
    | 'unsupported'
    | 'configuration'
    | 'unavailable'
    | 'failed'
    | 'timed_out'
    | 'too_large';

export class PullRequestDescriptionError extends Error {
    constructor(
        readonly reason: PullRequestDescriptionFailure,
        /** A plain sentence for the person when the writer knew why before it started (`GenerateFailure.hint`). */
        readonly hint?: string
    ) {
        super(`Pull request description: ${reason}`);
        this.name = 'PullRequestDescriptionError';
    }
}
