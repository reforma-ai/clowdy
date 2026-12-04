const REMOTE_PREFIX = 'origin/';

/**
 * A base as the window says it. Git writes the branches of the remote as `origin/main`, but the window makes no difference between a branch and its copy on origin, so every place
 * that names a base says `main`. The ref itself (what is sent to the daemon) stays as git writes it.
 */
export const baseDisplayName = (name: string): string =>
    name.startsWith(REMOTE_PREFIX) ? name.slice(REMOTE_PREFIX.length) : name;
