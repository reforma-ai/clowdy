/* For tests only: events as GitHub documents them, with the fields that stand in every one and that nobody here reads. */

const AT = '2027-01-04T10:00:00Z';

export const TEST_APP = {
    id: 7,
    slug: 'clowdy-test',
    clientId: 'Iv1.client',
    clientSecret: 'client-secret-of-the-app',
    webhookSecret: 'webhook-secret-of-the-app',
};

export const user = (login: string, id: number) => ({
    login,
    id,
    node_id: `U_${id}`,
    html_url: `https://github.com/${login}`,
    type: login.endsWith('[bot]') ? 'Bot' : 'User',
    site_admin: false,
});
export const ANN = user('ann', 501);
export const EVE = user('eve', 666);
export const APP_BOT = user('clowdy-test[bot]', 700);

const repository = (owner: string, name: string, id: number) => ({
    id,
    node_id: `R_${id}`,
    name,
    full_name: `${owner}/${name}`,
    private: true,
    owner: user(owner, 900),
    html_url: `https://github.com/${owner}/${name}`,
    fork: false,
    default_branch: 'main',
});
const frame = (action: string, { installation = 11, repo = repository('acme', 'app', 22), sender = ANN } = {}) => ({
    action,
    repository: repo,
    organization: { login: repo.owner.login, id: 900 },
    installation: { id: installation, node_id: `I_${installation}` },
    sender,
});
type Frame = Parameters<typeof frame>[1];

export interface PullOptions {
    number?: number;
    title?: string;
    body?: string | null;
    author?: ReturnType<typeof user> | null;
    labels?: string[];
    base?: string;
    draft?: boolean;
    state?: string;
    at?: string;
}
const pullRequest = ({
    number = 12,
    title = 'Fix the login',
    body = 'It failed on Mondays',
    author = ANN,
    labels = [],
    base = 'main',
    draft = false,
    state = 'open',
    at = AT,
}: PullOptions = {}) => ({
    url: `https://api.github.com/repos/acme/app/pulls/${number}`,
    id: 1000 + number,
    html_url: `https://github.com/acme/app/pull/${number}`,
    number,
    state,
    locked: false,
    title,
    user: author,
    body,
    labels: labels.map((name, index) => ({ id: index, name, color: 'ffffff', default: false })),
    draft,
    head: { label: 'acme:fix', ref: 'fix', sha: 'a'.repeat(40), repo: { id: 22 } },
    base: { label: `acme:${base}`, ref: base, sha: 'b'.repeat(40), repo: { id: 22 } },
    created_at: at,
    updated_at: at,
});

export const pullRequestEvent = (action: string, options: PullOptions = {}, more: object = {}, of: Frame = {}) => ({
    event: 'pull_request',
    payload: { ...frame(action, of), number: options.number ?? 12, pull_request: pullRequest(options), ...more },
});

interface CommentOptions extends PullOptions {
    by?: ReturnType<typeof user>;
    app?: { id: number; slug: string } | null;
    isIssue?: boolean;
}
const comment = (body: string | null, { by = ANN, app = null, at = AT, number = 12 }: CommentOptions) => ({
    id: 4000,
    html_url: `https://github.com/acme/app/pull/${number}#issuecomment-4000`,
    user: by,
    created_at: at,
    updated_at: at,
    author_association: 'MEMBER',
    body,
    performed_via_github_app: app,
});

export const commentEvent = (body: string, options: CommentOptions = {}, of: Frame = {}, action = 'created') => {
    const { number = 12, title = 'Fix the login', isIssue } = options;
    const page = `https://github.com/acme/app/${isIssue ? 'issues' : 'pull'}/${number}`;
    return {
        event: 'issue_comment',
        payload: {
            ...frame(action, { sender: options.by ?? ANN, ...of }),
            issue: {
                id: 2000 + number,
                number,
                title,
                html_url: page,
                state: 'open',
                user: ANN,
                labels: [],
                created_at: AT,
                updated_at: AT,
                ...(!isIssue && {
                    draft: false,
                    pull_request: {
                        url: `https://api.github.com/repos/acme/app/pulls/${number}`,
                        html_url: page,
                        diff_url: `${page}.diff`,
                        patch_url: `${page}.patch`,
                        merged_at: null,
                    },
                }),
            },
            comment: comment(body, options),
        },
    };
};

export const reviewEvent = (
    body: string | null,
    options: CommentOptions = {},
    of: Frame = {},
    action = 'submitted'
) => ({
    event: 'pull_request_review',
    payload: {
        ...frame(action, { sender: options.by ?? ANN, ...of }),
        review: {
            id: 5000,
            user: options.by ?? ANN,
            body,
            commit_id: 'a'.repeat(40),
            submitted_at: options.at ?? AT,
            state: 'commented',
            html_url: 'https://github.com/acme/app/pull/12#pullrequestreview-5000',
        },
        pull_request: pullRequest(options),
    },
});

export const lineCommentEvent = (
    body: string,
    {
        drafted,
        line = 7,
        path = 'src/login.ts',
        ...options
    }: CommentOptions & { drafted?: string; line?: number | null; path?: string } = {},
    of: Frame = {}
) => ({
    event: 'pull_request_review_comment',
    payload: {
        ...frame('created', { sender: options.by ?? ANN, ...of }),
        comment: {
            ...comment(body, options),
            ...(drafted && { created_at: drafted, updated_at: drafted }),
            pull_request_review_id: 5000,
            path,
            line,
            diff_hunk: '@@ -1 +1 @@',
        },
        pull_request: pullRequest(options),
    },
});

export const checksEvent = (
    conclusion: string,
    {
        number = 12,
        commit = 'a'.repeat(40),
        at = AT,
        action = 'completed',
        isFork = false,
    }: { number?: number; commit?: string; at?: string; action?: string; isFork?: boolean } = {}
) => ({
    event: 'check_suite',
    payload: {
        ...frame(action),
        check_suite: {
            id: 6000,
            head_branch: 'fix',
            head_sha: commit,
            status: 'completed',
            conclusion,
            app: { id: 15368, slug: 'github-actions' },
            created_at: at,
            updated_at: at,
            pull_requests: isFork
                ? []
                : [
                      {
                          id: 1000 + number,
                          number,
                          url: `https://api.github.com/repos/acme/app/pulls/${number}`,
                          head: { ref: 'fix', sha: commit, repo: { id: 22, name: 'app' } },
                          base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 22, name: 'app' } },
                      },
                  ],
        },
    },
});

/** What the App gets without asking for it. It has no repository, and the first one not even an installation. */
export const pingEvent = {
    event: 'ping',
    payload: { zen: 'Keep it logically awesome.', hook_id: 1, hook: { type: 'App' } },
};
export const installationEvent = {
    event: 'installation',
    payload: { action: 'created', installation: { id: 11, account: user('acme', 900) }, repositories: [], sender: ANN },
};
