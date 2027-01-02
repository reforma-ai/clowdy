/** The GitHub App of this Cloud. Its key stays with the server, which makes the tokens. */
export interface GitHubApp {
    id: number;
    /** Its name in addresses, and what people tag: `@slug`. */
    slug: string;
    clientId: string;
    clientSecret: string;
    webhookSecret: string;
    /** What GitHub says about an installation, or nothing when there is none. */
    installation(id: number): Promise<GitHubInstallation | undefined>;
    /** Does one thing with a token that is made for it and given back after. Without `repositoryId` the token is for every repository of the installation. */
    withToken<T>(
        access: { installationId: number; repositoryId?: number; permissions: GitHubTokenPermissions },
        use: (token: string) => Promise<T>
    ): Promise<T>;
}

export interface GitHubInstallation {
    account: string;
    isSuspended: boolean;
    permissions: Readonly<Record<string, unknown>>;
}

export interface GitHubTokenPermissions {
    metadata?: 'read';
    pull_requests?: 'read' | 'write';
}

export const GITHUB_API = 'https://api.github.com';

export const apiHeaders = (authorization: string) => ({
    authorization,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'Clowdy-Backend',
});
