/** Portable Git sources accept only ordinary HTTPS and SSH repositories. */
export function isRemoteGitUrl(value: unknown): value is string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters in portable Git sources
    if (typeof value !== 'string' || value.length > 2000 || /[\s\x00-\x1f\x7f\\]/.test(value)) return false;
    const host = '[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?';
    const scp = new RegExp(`^git@(${host}):([^/?#][^?#]*)$`);
    if (scp.test(value)) return true;
    const address = new RegExp(`^(https|ssh)://(git@)?(${host})(?::([0-9]+))?(/[^?#]+)$`).exec(value);
    if (!address || (address[1] === 'https' && address[2])) return false;
    try {
        const url = new URL(value);
        return !url.password && (!url.username || (url.protocol === 'ssh:' && url.username === 'git'));
    } catch {
        return false;
    }
}
