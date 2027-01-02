import { createHmac, timingSafeEqual } from 'node:crypto';

import { isTagged } from './text';

import type {
    IntegrationActor,
    IntegrationEvent,
    IntegrationReading,
    IntegrationRequest,
    IntegrationShared,
} from '../module';
import type { GitHubApp } from './app';

/* What of GitHub's documented payloads is read. A field that is not there throws, and then the event cannot be read. */

interface User {
    id: number;
    login: string;
}
interface Repository {
    id: number;
    name: string;
    owner: { login: string };
    html_url: string;
}
interface PullRequest {
    number: number;
    title: string;
    html_url: string;
    state: string;
    draft?: boolean;
    body: string | null;
    user: User | null;
    labels: { name: string }[];
    base: { ref: string };
    updated_at: string;
}
interface Comment {
    body: string | null;
    user: User | null;
    created_at: string;
    updated_at: string;
    /** There when an App wrote it, also in the name of a person. */
    performed_via_github_app?: { id: number } | null;
}
interface Payload {
    action?: string;
    installation?: { id?: unknown };
    repository: Repository;
    pull_request: PullRequest;
    label?: { name: string };
    changes?: { base?: { ref?: { from?: string } } };
    issue: { number: number; title: string; pull_request?: { html_url: string } };
    comment: Comment & { path?: string; line?: number | null };
    review: { body: string | null; user: User | null; submitted_at: string };
    /** Of a pull request of a fork it names none. */
    check_suite: {
        head_sha: string;
        conclusion: string | null;
        updated_at: string;
        pull_requests: { number: number }[];
    };
}

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;
const signatureOf = (headers: Headers) => SIGNATURE.exec(headers.get('x-hub-signature-256') ?? '')?.[1];
const payloadOf = ({ body }: IntegrationRequest) => JSON.parse(new TextDecoder().decode(body)) as Payload;

/** One address and one secret for the whole App. */
export const gitHubShared = ({ webhookSecret }: Pick<GitHubApp, 'webhookSecret'>): IntegrationShared => ({
    isSigned: headers => signatureOf(headers) !== undefined,
    verify({ headers, body }) {
        const given = signatureOf(headers);
        return (
            given !== undefined &&
            timingSafeEqual(Buffer.from(given, 'hex'), createHmac('sha256', webhookSecret).update(body).digest())
        );
    },
    accountOf(request) {
        const id = payloadOf(request).installation?.id;
        return Number.isSafeInteger(id) ? String(id) : undefined;
    },
});

const MAX_PATH = 300;
export const CHECKS_FAILED = 'checks_failed';

const IGNORE: IntegrationReading = { kind: 'ignore' };

/** Reads what starts something, and what a chat hears of: a pull request that could begin to fit, words that tag the agent, and checks that failed. */
export function readGitHubEvent(request: IntegrationRequest, app: Pick<GitHubApp, 'id' | 'slug'>): IntegrationReading {
    const payload = payloadOf(request);
    const id = request.headers.get('x-github-delivery') ?? '';
    const more = (() => {
        switch (request.headers.get('x-github-event')) {
            case 'pull_request':
                return opened(payload, app);
            case 'issue_comment':
                // An ordinary comment of a pull request. Those of an issue come the same way.
                return payload.action === 'created' && payload.issue.pull_request
                    ? said(payload, payload.comment, app)
                    : undefined;
            case 'pull_request_review':
                return payload.action === 'submitted'
                    ? said(payload, { ...payload.review, created_at: payload.review.submitted_at }, app)
                    : undefined;
            case 'check_suite':
                return payload.action === 'completed' ? checksFailed(payload) : undefined;
            case 'pull_request_review_comment': {
                if (payload.action !== 'created') return undefined;
                const { comment } = payload;
                return said(
                    payload,
                    comment,
                    app,
                    quoted(comment.path) + (comment.line ? ` line ${comment.line}` : '')
                );
            }
            default:
                return undefined;
        }
    })();
    return more ? { kind: 'event', event: { id, ...more } } : IGNORE;
}

type Read = Omit<IntegrationEvent, 'id'>;

function actorOf(user: User | null, { slug }: Pick<GitHubApp, 'slug'>): IntegrationActor | undefined {
    if (!user) return undefined;
    return {
        id: String(user.id),
        name: user.login,
        ...(user.login.toLowerCase() === `${slug}[bot]`.toLowerCase() && { isOwn: true as const }),
    };
}

function about({ repository }: Payload, { number, title, url }: { number: number; title: string; url: string }) {
    return {
        repository: repository.html_url,
        subject: {
            id: `${repository.id}#${number}`,
            title,
            url,
            place: {
                owner: repository.owner.login,
                name: repository.name,
                repositoryId: String(repository.id),
                number: String(number),
            },
        },
    };
}

/** A pull request that is ready for a review, when something changed that a condition looks at. New commits change nothing of it. */
function opened(payload: Payload, app: Pick<GitHubApp, 'slug'>): Read | undefined {
    const { action, pull_request: pull, label, changes } = payload;
    if (pull.state !== 'open' || pull.draft) return undefined;
    const facts = { base: [pull.base.ref], labels: pull.labels.map(({ name }) => name) };
    const from = changes?.base?.ref?.from;
    let before: Read['before'];
    if (action === 'labeled' && label) before = { ...facts, labels: facts.labels.filter(name => name !== label.name) };
    else if (action === 'edited' && from !== undefined) before = { ...facts, base: [from] };
    // It can have been made ready while it was closed.
    else if (action !== 'opened' && action !== 'ready_for_review' && action !== 'reopened') return undefined;
    // Who can start is about the author, whoever added the label.
    const author = actorOf(pull.user, app);
    return {
        ...about(payload, { number: pull.number, title: pull.title, url: pull.html_url }),
        at: Date.parse(pull.updated_at),
        on: 'opened',
        facts,
        ...(before && { before }),
        ...(author && {
            by: { ...author, isAuthor: true as const, ...(action === 'opened' && { opened: true as const }) },
        }),
        ...(pull.body && { text: pull.body }),
    };
}

/** One suite is of one commit, which is nearly always in one pull request. The first one hears of it. */
function checksFailed(payload: Payload): Read | undefined {
    const { head_sha: commit, conclusion, updated_at, pull_requests } = payload.check_suite;
    const number = pull_requests[0]?.number;
    if (number === undefined || (conclusion !== 'failure' && conclusion !== 'timed_out')) return undefined;
    return {
        ...about(payload, { number, title: `#${number}`, url: `${payload.repository.html_url}/pull/${number}` }),
        at: Date.parse(updated_at),
        on: CHECKS_FAILED,
        facts: {},
        commit,
    };
}

/** A name that strangers chose, as one line that cannot be taken for words of the person who wrote. */
const quoted = (name = '') =>
    `"${name
        .replace(/[\p{Cc}\p{Zl}\p{Zp}"]+/gu, ' ')
        .trim()
        .slice(0, MAX_PATH)}"`;

function said(
    payload: Payload,
    { body, user, created_at, ...comment }: Pick<Comment, 'body' | 'user' | 'created_at'> & Partial<Comment>,
    app: Pick<GitHubApp, 'id' | 'slug'>,
    place?: string
): Read | undefined {
    if (!body || !isTagged(body, app.slug)) return undefined;
    const by = actorOf(user, app);
    const { issue, pull_request: pull } = payload;
    // A comment of a review is as old as its first draft, and is sent when the review is.
    const times = [created_at, comment.updated_at, pull?.updated_at].flatMap(time => (time ? [Date.parse(time)] : []));
    return {
        ...about(
            payload,
            pull
                ? { number: pull.number, title: pull.title, url: pull.html_url }
                : { number: issue.number, title: issue.title, url: issue.pull_request!.html_url }
        ),
        at: Math.max(...times),
        on: 'tagged',
        facts: {},
        ...(by && {
            by: { ...by, ...(comment.performed_via_github_app?.id === app.id && { isOwn: true as const }) },
        }),
        text: place ? `${body}\n\nAbout ${place}` : body,
    };
}
