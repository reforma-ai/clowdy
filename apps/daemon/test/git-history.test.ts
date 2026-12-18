import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commitScope } from '@clowdy/protocol';

import { CommandError } from '../src/errors';
import { avatarUrlForEmail, GitAvatarCache } from '../src/git/avatar';
import { placeChanges } from '../src/git/changes';
import { placeHistory } from '../src/git/history';
import { parseCommitRecords } from '../src/git/status';
import { cleanTempDirs, GIT_IDENTITY, git, makeRepo, startHarness, tempDir } from './helpers';

import type { GitHistoryResult } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';

afterAll(cleanTempDirs);

const placeAt = (path: string): Place => ({
    folder: { id: 'fld_test', path },
    path,
});

function commitWith(
    cwd: string,
    file: string,
    message: string,
    options: { author?: string; email?: string; date?: string } = {}
): string {
    writeFileSync(join(cwd, file), `${message}\n`);
    git(cwd, 'add', file);
    const author = options.author ?? 'Test';
    const email = options.email ?? 'test@example.com';
    const dateArgs = options.date ? ['--date', options.date] : [];
    const env = {
        ...process.env,
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: author,
        GIT_COMMITTER_EMAIL: email,
        ...(options.date && { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date }),
    };
    const res = Bun.spawnSync(['git', ...GIT_IDENTITY, 'commit', '-q', ...dateArgs, '-m', message], {
        cwd,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    if (res.exitCode !== 0) throw new Error(`commit failed: ${res.stderr.toString()}`);
    return git(cwd, 'rev-parse', 'HEAD');
}

describe('parseCommitRecords', () => {
    test('extracts author email, deduplicated co-authors, and strips Co-Authored-By trailers from body', () => {
        const raw =
            [
                'a'.repeat(40),
                'Maksim Kachurin',
                'max@example.com',
                '1700000000',
                'Add branch history',
                [
                    'Detailed explanation here.',
                    '',
                    'Co-Authored-By: Clowdy <noreply@clowdy.app>',
                    'co-authored-by: Maksim Kachurin <max@example.com>',
                    'Co-authored-by: Alice <alice@example.com>',
                    'Co-Authored-By: Alice <ALICE@example.com>',
                ].join('\n'),
            ].join('\x1f') + '\0';

        expect(parseCommitRecords(raw, { includeBody: true })).toEqual([
            {
                sha: 'a'.repeat(40),
                shortSha: 'aaaaaaa',
                subject: 'Add branch history',
                body: 'Detailed explanation here.',
                author: 'Maksim Kachurin',
                authorEmail: 'max@example.com',
                coAuthors: [
                    { name: 'Clowdy', email: 'noreply@clowdy.app' },
                    { name: 'Alice', email: 'alice@example.com' },
                ],
                committedAt: 1700000000 * 1000,
            },
        ]);
    });
});

describe('placeHistory', () => {
    test('returns isRepository false outside a git repo and empty commits on an unborn branch', async () => {
        expect(await placeHistory(placeAt(tempDir('not-a-repo')))).toEqual({ isRepository: false });

        const unborn = tempDir('unborn');
        git(unborn, 'init', '-q', '-b', 'main');
        expect(await placeHistory(placeAt(unborn))).toEqual({ isRepository: true, commits: [] });
    });

    test('paginates commits deterministically from HEAD and from a pinned ref', async () => {
        const repo = makeRepo(tempDir('history-pages'));
        const c2 = commitWith(repo, 'a.txt', 'Commit 2', { date: '2026-01-02T10:00:00Z' });
        const c3 = commitWith(repo, 'b.txt', 'Commit 3', { date: '2026-01-03T10:00:00Z' });
        const c4 = commitWith(repo, 'c.txt', 'Commit 4', {
            author: 'Alice',
            email: '12345+alice@users.noreply.github.com',
            date: '2026-01-04T10:00:00Z',
        });

        const page1 = await placeHistory(placeAt(repo), { limit: 2, offset: 0 });
        expect(page1).toMatchObject({
            isRepository: true,
            refCommit: c4,
            nextOffset: 2,
        });
        expect(page1.isRepository && page1.commits.map(c => c.sha)).toEqual([c4, c3]);

        const page2 = await placeHistory(placeAt(repo), {
            ref: page1.isRepository ? page1.refCommit : undefined,
            offset: page1.isRepository ? page1.nextOffset : undefined,
            limit: 2,
        });
        expect(page2.isRepository).toBe(true);
        if (page2.isRepository) {
            expect(page2.commits.map(c => c.subject)).toEqual(['Commit 2', 'Initial commit']);
            expect(page2.nextOffset).toBeUndefined();
        }

        const fromC2 = await placeHistory(placeAt(repo), { ref: c2, limit: 10 });
        expect(fromC2.isRepository && fromC2.commits.map(c => c.sha)).toEqual([c2, git(repo, 'rev-parse', `${c2}^`)]);
    });

    test('searches by message, author, and reachable short SHA', async () => {
        const repo = makeRepo(tempDir('history-search'));
        commitWith(repo, 'a.txt', 'Refactor sidebar layout', { author: 'Maksim', email: 'max@example.com' });
        const aliceSha = commitWith(repo, 'b.txt', 'Fix login bug\n\nCo-Authored-By: Clowdy <noreply@clowdy.app>', {
            author: 'Alice',
            email: 'alice@example.com',
        });
        commitWith(repo, 'c.txt', 'Update docs', { author: 'Bob', email: 'bob@example.com' });

        const byMsg = await placeHistory(placeAt(repo), { query: 'sidebar' });
        expect(byMsg.isRepository && byMsg.commits.map(c => c.subject)).toEqual(['Refactor sidebar layout']);

        const byAuthor = await placeHistory(placeAt(repo), { query: 'alice' });
        expect(byAuthor.isRepository && byAuthor.commits.map(c => c.sha)).toEqual([aliceSha]);

        const bySha = await placeHistory(placeAt(repo), { query: aliceSha.slice(0, 7) });
        expect(bySha.isRepository && bySha.commits.map(c => c.sha)).toEqual([aliceSha]);

        // A branch named like hex (`dead`) must not match `--disambiguate` SHA lookup.
        git(repo, 'branch', 'dead');
        const byHexBranchName = await placeHistory(placeAt(repo), { query: 'dead' });
        expect(byHexBranchName.isRepository && byHexBranchName.commits).toEqual([]);
    });

    test('paginates merged grep + author matches deterministically without skipping across pages', async () => {
        const repo = makeRepo(tempDir('history-merged-pages'));
        const c1 = commitWith(repo, '1.txt', 'Fix alpha widget', {
            author: 'Other',
            email: 'other@example.com',
            date: '2025-01-01T10:00:00Z',
        });
        const c2 = commitWith(repo, '2.txt', 'Unrelated change', {
            author: 'needle',
            email: 'needle@example.com',
            date: '2025-01-02T10:00:00Z',
        });
        const c3 = commitWith(repo, '3.txt', 'Second needle fix', {
            author: 'Other',
            email: 'other@example.com',
            date: '2025-01-03T10:00:00Z',
        });
        commitWith(repo, '1b.txt', 'Follow up', {
            author: 'Other',
            email: 'other@example.com',
            date: '2025-01-04T10:00:00Z',
        });

        const page1 = await placeHistory(placeAt(repo), { query: 'needle', offset: 0, limit: 1 });
        expect(page1.isRepository && page1.commits.map(c => c.sha)).toEqual([c3]);
        expect(page1.isRepository && page1.nextOffset).toBe(1);

        const page2 = await placeHistory(placeAt(repo), { query: 'needle', offset: 1, limit: 1 });
        expect(page2.isRepository && page2.commits.map(c => c.sha)).toEqual([c2]);
        expect(page2.isRepository && page2.nextOffset).toBeUndefined();
        void c1;
    });

    test('validates invalid ref, limit, and offset and attaches commit metadata in placeChanges', async () => {
        const repo = makeRepo(tempDir('history-errors'));
        const sha = commitWith(
            repo,
            'x.txt',
            'Feature commit\n\nBody text.\n\nCo-Authored-By: Clowdy <noreply@clowdy.app>'
        );

        await expect(placeHistory(placeAt(repo), { ref: 'main' })).rejects.toBeInstanceOf(CommandError);
        await expect(placeHistory(placeAt(repo), { ref: '0123456789abcdef' })).rejects.toMatchObject({
            code: 'not_found',
        });
        await expect(placeHistory(placeAt(repo), { limit: 0 })).rejects.toMatchObject({ code: 'invalid' });
        await expect(placeHistory(placeAt(repo), { offset: -1 })).rejects.toMatchObject({ code: 'invalid' });

        const detail = await placeChanges(placeAt(repo), commitScope(sha));
        expect(detail.isRepository && detail.commit).toMatchObject({
            sha,
            shortSha: sha.slice(0, 7),
            subject: 'Feature commit',
            body: 'Body text.',
            coAuthors: [{ name: 'Clowdy', email: 'noreply@clowdy.app' }],
        });
    });
});

describe('avatarUrlForEmail & GitAvatarCache', () => {
    test('maps GitHub noreply, Gravatar, and Clowdy addresses', () => {
        expect(avatarUrlForEmail('noreply@clowdy.app')).toBe('https://github.com/clowdy-app.png?size=64');
        expect(avatarUrlForEmail('123456+octocat@users.noreply.github.com')).toBe(
            'https://avatars.githubusercontent.com/u/123456?s=64'
        );
        expect(avatarUrlForEmail('octocat@users.noreply.github.com')).toBe('https://github.com/octocat.png?size=64');
        const hash = createHash('sha256').update('max@example.com').digest('hex');
        expect(avatarUrlForEmail(' Max@Example.com ')).toBe(`https://gravatar.com/avatar/${hash}?s=64&d=404`);
        expect(() => avatarUrlForEmail('not-an-email')).toThrow(CommandError);
    });

    test('caches raster responses, deduplicates concurrent fetches, and rejects non-raster types', async () => {
        let calls = 0;
        const cache = new GitAvatarCache({
            fetch: (async input => {
                calls++;
                const url = String(input);
                if (url.includes('avatars.githubusercontent.com/u/10')) {
                    return new Response(new Uint8Array([1, 2, 3]), {
                        status: 200,
                        headers: { 'content-type': 'image/png' },
                    });
                }
                if (url.includes('github.com/svguser.png')) {
                    return new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
                }
                return new Response(null, { status: 404 });
            }) as typeof fetch,
        });

        const [first, second] = await Promise.all([
            cache.get('10+gh@users.noreply.github.com'),
            cache.get('10+gh@users.noreply.github.com'),
        ]);
        expect(calls).toBe(1);
        expect(first?.contentType).toBe('image/png');
        expect(second?.bytes).toEqual(new Uint8Array([1, 2, 3]));

        expect(await cache.get('svguser@users.noreply.github.com')).toBeUndefined();
        expect(await cache.get('missing@example.com')).toBeUndefined();
        expect(calls).toBe(3);
    });

    test('rejects oversized streamed avatars and retries 5xx errors after short backoff', async () => {
        let now = 1000;
        let bigCalls = 0;
        let errCalls = 0;
        const cache = new GitAvatarCache({
            now: () => now,
            fetch: (async input => {
                const url = String(input);
                if (url.includes('big')) {
                    bigCalls++;
                    const stream = new ReadableStream({
                        start(controller) {
                            controller.enqueue(new Uint8Array(200 * 1024));
                            controller.enqueue(new Uint8Array(100 * 1024));
                            controller.close();
                        },
                    });
                    return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } });
                }
                errCalls++;
                if (errCalls === 1) return new Response(null, { status: 503 });
                return new Response(new Uint8Array([9, 8]), { status: 200, headers: { 'content-type': 'image/png' } });
            }) as typeof fetch,
        });

        expect(await cache.get('big@users.noreply.github.com')).toBeUndefined();
        expect(bigCalls).toBe(1);

        expect(await cache.get('flaky@example.com')).toBeUndefined();
        expect(await cache.get('flaky@example.com')).toBeUndefined();
        expect(errCalls).toBe(1);

        now += 16_000;
        const recovered = await cache.get('flaky@example.com');
        expect(recovered?.bytes).toEqual(new Uint8Array([9, 8]));
        expect(errCalls).toBe(2);
    });
});

describe('HTTP git history & avatar routes', () => {
    test('serves GET /v1/projects/:id/git/history and GET /v1/git/avatar', async () => {
        const repo = makeRepo(tempDir('history-http'));
        const sha = commitWith(repo, 'file.txt', 'First feature', { email: 'test@example.com' });
        const h = await startHarness();
        try {
            const { project } = h.ok('project.add', { folders: [repo] });
            const folderId = project.folders[0]!.id;

            const res = await h.fetch(
                `/v1/projects/${project.id}/git/history?folderId=${encodeURIComponent(folderId)}&limit=1`
            );
            expect(res.status).toBe(200);
            const body = (await res.json()) as GitHistoryResult;
            expect(body.isRepository).toBe(true);
            if (body.isRepository) {
                expect(body.commits).toHaveLength(1);
                expect(body.commits[0]?.sha).toBe(sha);
                expect(body.nextOffset).toBe(1);
            }

            const invalidAvatar = await h.fetch('/v1/git/avatar?email=not-an-email');
            expect(invalidAvatar.status).toBe(400);
        } finally {
            await h.stop();
        }
    });
});
