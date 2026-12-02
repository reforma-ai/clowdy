import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const target = () => ({ branch: 'feature', commit: head, base: { name: 'main', commit: base } });
const writer = (generate = async (_input: unknown) => ({ title: 'Change', body: 'Checks unknown' })) => ({
    generate,
    stop() {},
});
const service = (write = writer()) =>
    new CreatePullRequests(
        { setting: id => id === 'codex', gitTextProviders: () => ['codex'] },
        { signedIn: async () => true },
        write
    );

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
 *'--method POST'*) touch "$PR_TEST_DIR/created"; printf '%s\n' "$@" > "$PR_TEST_DIR/post-args"; if test -f "$PR_TEST_DIR/bad-response"; then printf 'bad'; else printf '%s' '{"html_url":"https://github.com/example/repo/pull/1"}'; fi ;;
 *'/git/ref/heads/feature'*) printf '{"object":{"sha":"%s"}}' "$(cat "$PR_TEST_DIR/head")" ;;
 *'/git/ref/heads/main'*) printf '{"object":{"sha":"%s"}}' "$(cat "$PR_TEST_DIR/base")" ;;
 *'/git/ref/heads/next'*) if test -f "$PR_TEST_DIR/change-on-read"; then touch "$PR_TEST_DIR/base-setting-changed"; fi; printf '{"object":{"sha":"%s"}}' "$(cat "$PR_TEST_DIR/base")" ;;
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
    it('adds attribution to the generated description when requested', async () => {
        await service().create(place(), { ...target(), attribution: true }, new AbortController().signal);
        expect(readFileSync(join(dir, 'post-args'), 'utf8')).toContain(
            'body=Checks unknown\n\nMade with [Clowdy](https://github.com/reforma-ai/clowdy)\n'
        );
    });

    it('keeps the generated description unchanged when attribution is disabled', async () => {
        await service().create(place(), { ...target(), attribution: false }, new AbortController().signal);
        expect(readFileSync(join(dir, 'post-args'), 'utf8')).toContain('body=Checks unknown\n');
        expect(readFileSync(join(dir, 'post-args'), 'utf8')).not.toContain('Made with [Clowdy]');
    });

    it('drops a trailing attribution footer when attribution is disabled', async () => {
        const body = 'Checks unknown\n\nMade with [Clowdy](https://github.com/reforma-ai/clowdy)';
        await service(writer(async () => ({ title: 'Change', body }))).create(
            place(),
            { ...target(), attribution: false },
            new AbortController().signal
        );
        const posted = readFileSync(join(dir, 'post-args'), 'utf8');
        expect(posted).toContain('body=Checks unknown\n');
        expect(posted).not.toContain('Made with [Clowdy]');
    });

    it('does not add the footer twice when it is already in the generated body', async () => {
        const footer = 'Made with [Clowdy](https://github.com/reforma-ai/clowdy)';
        await service(writer(async () => ({ title: 'Change', body: `Checks unknown\n\n${footer}` }))).create(
            place(),
            { ...target(), attribution: true },
            new AbortController().signal
        );
        expect(readFileSync(join(dir, 'post-args'), 'utf8').split(footer)).toHaveLength(2);
    });

    it.each(['https://gitlab.com/group/subgroup/repo.git', 'git@git.example.com:team/subgroup/repo.git'])(
        'rejects creation for an unsupported or unknown host %s',
        async address => {
            git('remote', 'set-url', 'origin', address);
            await expect(service().create(place(), target(), new AbortController().signal)).rejects.toMatchObject({
                code: 'invalid',
            });
            expect(existsSync(join(dir, 'created'))).toBe(false);
        }
    );

    it('creates a pull request on an authenticated enterprise host', async () => {
        git('remote', 'set-url', 'origin', 'git@ghe.example.com:example/repo.git');
        expect(await service().create(place(), target(), new AbortController().signal)).toEqual({
            url: 'https://github.com/example/repo/pull/1',
        });
        expect(existsSync(join(dir, 'created'))).toBe(true);
    });

    it('rejects a stale displayed comparison before calling the agent', async () => {
        let generated = false;
        const action = service(
            writer(async () => {
                generated = true;
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(
            action.create(place(), { ...target(), base: { name: 'main', commit: head } }, new AbortController().signal)
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(generated).toBe(false);
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

    it('rejects a comparison against another remote', async () => {
        git('update-ref', 'refs/remotes/upstream/next', base);
        const configured = place();
        configured.folder.settings = { baseBranch: 'upstream/next' };
        await expect(
            service().create(
                configured,
                { ...target(), base: { name: 'upstream/next', commit: base } },
                new AbortController().signal
            )
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

    it('uses the configured origin base for the description and creation, even when GitHub defaults to main', async () => {
        git('update-ref', 'refs/remotes/origin/next', base);
        const configured = place();
        configured.folder.settings = { baseBranch: 'origin/next' };
        let comparison: unknown;
        const action = service(
            writer(async input => {
                comparison = input;
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await action.create(
            configured,
            { ...target(), base: { name: 'origin/next', commit: base } },
            new AbortController().signal
        );
        expect(comparison).toMatchObject({ base, head });
        expect(readFileSync(join(dir, 'post-args'), 'utf8')).toContain('base=next\n');
    });

    it('targets the explicit worktree base even when a PR hint names another branch', async () => {
        git('update-ref', 'refs/remotes/origin/next', base);
        const configured = place();
        configured.workspace = {
            id: 'w',
            projectId: 'p',
            folderId: 'f',
            path: dir,
            managed: false,
            ready: true,
            createdAt: 1,
            comparisonBase: 'origin/next',
        };
        await service().create(
            configured,
            { ...target(), base: { name: 'origin/next', commit: base } },
            new AbortController().signal,
            async () => ({ place: configured, options: { base: 'main' } })
        );
        expect(readFileSync(join(dir, 'post-args'), 'utf8')).toContain('base=next\n');
    });

    it('refuses creation when a worktree comparison changes during generation', async () => {
        git('update-ref', 'refs/remotes/origin/next', base);
        const configured = place();
        configured.workspace = {
            id: 'w',
            projectId: 'p',
            folderId: 'f',
            path: dir,
            managed: false,
            ready: true,
            createdAt: 1,
            comparisonBase: 'origin/next',
        };
        let latest = configured;
        const action = service(
            writer(async () => {
                latest = { ...configured, workspace: { ...configured.workspace!, comparisonBase: 'main' } };
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(
            action.create(
                configured,
                { ...target(), base: { name: 'origin/next', commit: base } },
                new AbortController().signal,
                async () => ({ place: latest, options: {} })
            )
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

    it('refuses a comparison setting changed during generation', async () => {
        git('update-ref', 'refs/remotes/origin/next', base);
        const initial = place();
        initial.folder.settings = { baseBranch: 'origin/next' };
        let latest = initial;
        const action = service(
            writer(async () => {
                latest = { ...initial, folder: { ...initial.folder, settings: { baseBranch: 'main' } } };
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(
            action.create(
                initial,
                { ...target(), base: { name: 'origin/next', commit: base } },
                new AbortController().signal,
                async () => ({ place: latest, options: {} })
            )
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

    it('refuses a comparison setting changed while GitHub is answering the final base read', async () => {
        git('update-ref', 'refs/remotes/origin/next', base);
        const initial = place();
        initial.folder.settings = { baseBranch: 'origin/next' };
        const action = service(
            writer(async () => {
                writeFileSync(join(dir, 'change-on-read'), '');
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        await expect(
            action.create(
                initial,
                { ...target(), base: { name: 'origin/next', commit: base } },
                new AbortController().signal,
                async () => ({
                    place: existsSync(join(dir, 'base-setting-changed'))
                        ? { ...initial, folder: { ...initial.folder, settings: { baseBranch: 'main' } } }
                        : initial,
                    options: {},
                })
            )
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(existsSync(join(dir, 'created'))).toBe(false);
    });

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
    it('stops the writer during generation and never posts the pull request', async () => {
        const controller = new AbortController();
        let started!: () => void;
        const entered = new Promise<void>(resolve => (started = resolve));
        let seen: AbortSignal | undefined;
        const action = service(
            writer(async (value: unknown) => {
                const input = value as { signal: AbortSignal };
                seen = input.signal;
                started();
                await new Promise<void>(resolve =>
                    input.signal.addEventListener('abort', () => resolve(), { once: true })
                );
                return { title: 'Change', body: 'Checks unknown' };
            })
        );
        const pending = action.create(place(), target(), controller.signal);
        await entered;
        controller.abort();
        await expect(pending).rejects.toBeDefined();
        expect(seen?.aborted).toBe(true);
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
