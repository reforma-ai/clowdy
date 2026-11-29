import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CreatePullRequests } from '../src/git/createPullRequest';
import { PullRequestDescriptionError } from '../src/providers/prDescription';

import type { Place } from '../src/domain/places';

let dir: string;
let originalPath: string | undefined;
let base: string;
let head: string;
const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: dir });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
};
const place = () => ({ path: dir, folder: { id: 'f', name: 'f', path: dir } }) as Place;
const target = () => ({ branch: 'feature', commit: head });
const writer = (generate = async (_input: unknown) => ({ title: 'Change', body: 'Checks unknown' })) => ({
    generate,
    stop() {},
});
const service = (write = writer()) =>
    new CreatePullRequests({ setting: id => id === 'codex' }, { signedIn: async () => true }, write);

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clowdy-pr-'));
    git('init', '-q', '-b', 'main');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', '/dev/null');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.test');
    git('commit', '--allow-empty', '-qm', 'base');
    base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'feature');
    git('commit', '--allow-empty', '-qm', 'change');
    head = git('rev-parse', 'HEAD');
    git('remote', 'add', 'origin', 'https://github.com/example/repo.git');
    originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath}`;
    process.env.PR_TEST_DIR = dir;
    writeFileSync(join(dir, 'base'), base);
    writeFileSync(join(dir, 'head'), head);
    writeFileSync(
        join(dir, 'gh'),
        `#!/bin/sh
case "$*" in
 *'--method POST'*) touch "$PR_TEST_DIR/created"; if test -f "$PR_TEST_DIR/bad-response"; then printf 'bad'; else printf '%s' '{"html_url":"https://github.com/example/repo/pull/1"}'; fi ;;
 *'/git/ref/heads/feature'*) printf '{"object":{"sha":"%s"}}' "$(cat "$PR_TEST_DIR/head")" ;;
 *'/git/ref/heads/main'*) printf '{"object":{"sha":"%s"}}' "$(cat "$PR_TEST_DIR/base")" ;;
 *'/pulls?state=open'*) if test -f "$PR_TEST_DIR/duplicate"; then printf '[{}]'; else printf '[]'; fi ;;
 *) printf '%s' '{"default_branch":"main"}' ;;
esac
`
    );
    chmodSync(join(dir, 'gh'), 0o755);
});
afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.PR_TEST_DIR;
    rmSync(dir, { recursive: true, force: true });
});

describe('creating a described PR', () => {
    it('reports unsupported Codex configuration before creating a pull request', async () => {
        const action = service(
            writer(async () => {
                throw new PullRequestDescriptionError('configuration');
            })
        );
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('Codex configuration'),
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

    it('reports an uncertain result when GitHub returns malformed creation output', async () => {
        writeFileSync(join(dir, 'bad-response'), '');
        await expect(service().create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'unavailable',
            message: expect.stringContaining('refresh'),
        });
        expect(existsSync(join(dir, 'created'))).toBe(true);
    });
    it('creates from pinned comparison of 200 commits', async () => {
        for (let i = 0; i < 199; i++) git('commit', '--allow-empty', '-qm', `change ${i}`);
        head = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'head'), head);
        let comparison: unknown;
        const action = service(
            writer(async input => {
                comparison = input;
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        expect(await action.create(place(), target(), new AbortController().signal)).toEqual({
            url: 'https://github.com/example/repo/pull/1',
        });
        expect(comparison).toMatchObject({ base, head });
        expect(git('rev-list', '--count', `${base}..${head}`)).toBe('200');
        expect(existsSync(join(dir, 'created'))).toBe(true);
    });
    it('refuses an existing PR', async () => {
        writeFileSync(join(dir, 'duplicate'), '');
        await expect(service().create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
    it('refuses a remote head changed while writing', async () => {
        const action = service(
            writer(async () => {
                writeFileSync(join(dir, 'head'), base);
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
    it('refuses a local branch changed while writing', async () => {
        const action = service(
            writer(async () => {
                git('switch', '-q', 'main');
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
    it('rejects simultaneous requests for the same branch', async () => {
        let release!: () => void;
        let started!: () => void;
        const ready = new Promise<void>(resolve => {
            started = resolve;
        });
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const action = service(
            writer(async () => {
                started();
                await gate;
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        const first = action.create(place(), target(), new AbortController().signal);
        await ready;
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        release();
        expect(await first).toEqual({ url: 'https://github.com/example/repo/pull/1' });
    });
    it('cancels before creating', async () => {
        const controller = new AbortController();
        const action = service(
            writer(async () => {
                controller.abort();
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(action.create(place(), target(), controller.signal)).rejects.toBeDefined();
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
    it('refuses a duplicate opened while writing', async () => {
        const action = service(
            writer(async () => {
                writeFileSync(join(dir, 'duplicate'), '');
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
    it('refuses a base changed while writing', async () => {
        const action = service(
            writer(async () => {
                writeFileSync(join(dir, 'base'), head);
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(action.create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
            code: 'conflict',
        });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });
});
