import { DEFAULT_GIT_HISTORY_LIMIT, MAX_GIT_HISTORY_LIMIT, MAX_GIT_HISTORY_QUERY_LENGTH } from '@clowdy/protocol';

import { gitRead } from '../domain/git';
import { invalid, notFound, unavailable } from '../errors';
import { workingTreeRoot } from './state';
import {
    commitAt,
    GIT_COMMIT_DETAIL_FORMAT,
    headCommit,
    isAncestor,
    parseCommitRecords,
    readCommitDetails,
} from './status';

import type { GitCommit, GitHistoryResult } from '@clowdy/protocol';
import type { Place } from '../domain/places';

const MAX_HISTORY_OFFSET = 10_000;
const HEX_HASH = /^[0-9a-f]{7,64}$/i;
const SHORT_HEX = /^[0-9a-f]{4,64}$/i;

export interface HistoryOptions {
    /** Commit SHA to start reading from; defaults to HEAD. */
    ref?: string;
    /** Zero-based offset into the resolved `refCommit` history. */
    offset?: number;
    /** Maximum number of commits per page (1..MAX_GIT_HISTORY_LIMIT). */
    limit?: number;
    /** Search string matching subject/body, author, or SHA. */
    query?: string;
}

function clampLimit(limit: number | undefined): number {
    if (limit === undefined) return DEFAULT_GIT_HISTORY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) throw invalid('The history limit must be a positive integer');
    return Math.min(limit, MAX_GIT_HISTORY_LIMIT);
}

function checkOffset(offset: number | undefined): number {
    if (offset === undefined) return 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_HISTORY_OFFSET)
        throw invalid('The history offset is out of range');
    return offset;
}

async function runHistoryLog(cwd: string, args: string[]): Promise<GitCommit[]> {
    const read = await gitRead(
        cwd,
        ['log', '-z', '--no-color', '--no-show-signature', `--format=${GIT_COMMIT_DETAIL_FORMAT}`, ...args],
        { parsed: true }
    );
    if (!read.ok) throw unavailable('git did not answer');
    return parseCommitRecords(read.stdout, { includeBody: true });
}

async function resolveCommitByPrefix(cwd: string, prefix: string, refCommit: string): Promise<GitCommit | undefined> {
    // `--disambiguate` matches raw object IDs only, preventing branch or tag names like `dead` from matching.
    const candidates = await gitRead(cwd, ['rev-parse', `--disambiguate=${prefix}`], { parsed: true });
    if (!candidates.ok) return undefined;
    const shas = candidates.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => /^[0-9a-f]{40,}$/i.test(line))
        .slice(0, 8);
    for (const sha of shas) {
        if (!(await isAncestor(cwd, sha, refCommit))) continue;
        const detail = await readCommitDetails(cwd, sha);
        if (detail) return detail;
    }
    return undefined;
}

/**
 * Read a paginated, optionally filtered commit history starting from `options.ref` (or `HEAD`).
 * When `query` is present, matches commit messages, authors, or commit hashes reachable from `refCommit`.
 */
export async function placeHistory(place: Place, options: HistoryOptions = {}): Promise<GitHistoryResult> {
    const cwd = place.path;

    if (!(await workingTreeRoot(cwd))) return { isRepository: false };

    const limit = clampLimit(options.limit);
    const offset = checkOffset(options.offset);
    const rawQuery = options.query?.trim() ?? '';

    if (rawQuery.length > MAX_GIT_HISTORY_QUERY_LENGTH) {
        throw invalid(`Search query must be at most ${MAX_GIT_HISTORY_QUERY_LENGTH} characters`);
    }

    let refCommit: string | undefined;
    if (options.ref !== undefined && options.ref !== '') {
        if (!HEX_HASH.test(options.ref)) throw invalid('The history ref is not a commit hash');
        refCommit = await commitAt(cwd, options.ref);
        if (!refCommit) throw notFound('Commit', options.ref);
    } else {
        refCommit = await headCommit(cwd);
        if (!refCommit) return { isRepository: true, commits: [] };
    }

    if (rawQuery === '') {
        const commits = await runHistoryLog(cwd, [`--skip=${offset}`, `--max-count=${limit + 1}`, refCommit]);
        const hasMore = commits.length > limit;
        return {
            isRepository: true,
            refCommit,
            commits: commits.slice(0, limit),
            ...(hasMore && { nextOffset: offset + limit }),
        };
    }

    const fetchCount = offset + limit + 1;
    const [byMessage, byAuthor, shaMatch] = await Promise.all([
        runHistoryLog(cwd, [
            '--date-order',
            '--fixed-strings',
            '--regexp-ignore-case',
            `--grep=${rawQuery}`,
            `--max-count=${fetchCount}`,
            refCommit,
        ]),
        runHistoryLog(cwd, [
            '--date-order',
            '--fixed-strings',
            '--regexp-ignore-case',
            `--author=${rawQuery}`,
            `--max-count=${fetchCount}`,
            refCommit,
        ]),
        SHORT_HEX.test(rawQuery) ? resolveCommitByPrefix(cwd, rawQuery, refCommit) : Promise.resolve(undefined),
    ]);

    const merged = new Map<string, GitCommit>();
    if (shaMatch) merged.set(shaMatch.sha, shaMatch);
    for (const commit of byMessage) {
        if (!merged.has(commit.sha)) merged.set(commit.sha, commit);
    }
    for (const commit of byAuthor) {
        if (!merged.has(commit.sha)) merged.set(commit.sha, commit);
    }

    const ordered = [...merged.values()].sort((a, b) => b.committedAt - a.committedAt || a.sha.localeCompare(b.sha));
    const page = ordered.slice(offset, offset + limit);
    const hasMore = ordered.length > offset + limit;

    return {
        isRepository: true,
        refCommit,
        commits: page,
        ...(hasMore && { nextOffset: offset + limit }),
    };
}
