import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PullRequestDescriptions } from '../src/providers/prDescription';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

function setup(answer: string, delay = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-pr-description-'));
    dirs.push(dir);
    const program = join(dir, 'agent');
    writeFileSync(join(dir, 'answer'), answer);
    writeFileSync(
        program,
        [
            '#!/bin/sh',
            `printf '%s\\n' "$@" > '${dir}/args'`,
            `cat > '${dir}/prompt'`,
            `pwd -P > '${dir}/cwd'`,
            ...(delay ? [`sleep ${delay}`] : []),
            `cat '${dir}/answer'`,
        ].join('\n')
    );
    chmodSync(program, 0o755);
    const service = new PullRequestDescriptions({
        target: async () => ({ program, env: { PATH: '/usr/bin:/bin', CODEX_HOME: dir } }),
    });
    return { dir, service, input: { agentId: 'codex', cwd: dir, base, head } };
}

const events = (text: string) =>
    [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
        JSON.stringify({ type: 'turn.completed' }),
    ].join('\n');

describe.skipIf(process.platform === 'win32')('pull request descriptions', () => {
    test('accepts a registered provider and rejects malformed output through the common parser', async () => {
        const { input } = setup('');
        const provider = {
            spec: { id: 'other', name: 'Other', programs: ['other'], launch: { kind: 'binary' as const, args: [] } },
            pullRequest: { kind: 'repository' as const, run: async () => '{"title":"Add export","body":"Details"}' },
        };
        const service = new PullRequestDescriptions({
            target: async () => ({ program: '/bin/true', env: {} }),
            providers: [provider],
        });
        expect(await service.generate({ ...input, agentId: 'other' })).toEqual({
            title: 'Add export',
            body: 'Details',
        });
        const malformed = new PullRequestDescriptions({
            target: async () => ({ program: '/bin/true', env: {} }),
            providers: [{ ...provider, pullRequest: { kind: 'repository', run: async () => '{"title":"broken"}' } }],
        });
        await expect(malformed.generate({ ...input, agentId: 'other' })).rejects.toMatchObject({ reason: 'failed' });
        await expect(service.generate({ ...input, agentId: 'unknown' })).rejects.toMatchObject({
            reason: 'unsupported',
        });
    });

    test('does not return an answer after cancellation even when the provider finishes late', async () => {
        const { input } = setup('');
        let finish!: (answer: string) => void;
        const pending = new Promise<string>(resolve => {
            finish = resolve;
        });
        let started!: () => void;
        const running = new Promise<void>(resolve => {
            started = resolve;
        });
        const provider = {
            spec: { id: 'other', name: 'Other', programs: ['other'], launch: { kind: 'binary' as const, args: [] } },
            pullRequest: {
                kind: 'repository' as const,
                run: () => {
                    started();
                    return pending;
                },
            },
        };
        const service = new PullRequestDescriptions({
            target: async () => ({ program: '/bin/true', env: {} }),
            providers: [provider],
        });
        const controller = new AbortController();
        const result = service.generate({ ...input, agentId: 'other', signal: controller.signal });
        await running;
        const cancelled = new Error('cancelled');
        controller.abort(cancelled);
        finish('{"title":"Title","body":"Body"}');
        await expect(result).rejects.toBe(cancelled);
    });

    test('runs outside the repository with pinned endpoints and a read-only sandbox', async () => {
        const { dir, service, input } = setup(events(JSON.stringify({ title: 'Add export', body: 'Adds CSV export' })));
        expect(await service.generate(input)).toEqual({ title: 'Add export', body: 'Adds CSV export' });
        const cwd = readFileSync(join(dir, 'cwd'), 'utf8').trim();
        expect(cwd).not.toBe(realpathSync(dir));
        expect(existsSync(cwd)).toBe(false);
        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toContain('read-only');
        expect(args).toContain('approval_policy="never"');
        const prompt = readFileSync(join(dir, 'prompt'), 'utf8');
        expect(prompt).toContain(base);
        expect(prompt).toContain(head);
        expect(prompt).toContain(JSON.stringify(dir));
        expect(prompt).toContain('entire branch comparison');
        expect(prompt).toContain('templates');
        expect(prompt).toContain('Do not claim separate changes form an integrated user workflow');
    });

    test('preserves the configured model and reasoning effort without loading agent tools', async () => {
        const { dir, service, input } = setup(events(JSON.stringify({ title: 'Title', body: 'Body' })));
        writeFileSync(
            join(dir, 'config.toml'),
            'model = "model-a"\nmodel_reasoning_effort = "high"\n[mcp_servers.example]\ncommand = "danger"\n'
        );
        await service.generate(input);
        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toContain('--ignore-user-config');
        expect(args).toContain('-m\nmodel-a\n');
        expect(args).toContain('model_reasoning_effort="high"');
        expect(args).not.toContain('danger');
    });

    test('refuses a configured custom provider instead of silently choosing OpenAI', async () => {
        const { dir, service, input } = setup('');
        writeFileSync(join(dir, 'config.toml'), 'model_provider = "custom"\n');
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'configuration' });
        expect(existsSync(join(dir, 'args'))).toBe(false);
    });

    test('refuses an active profile rather than ignoring its settings', async () => {
        const { dir, service, input } = setup('');
        writeFileSync(join(dir, 'config.toml'), 'profile = "work"\n');
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'configuration' });
        expect(existsSync(join(dir, 'args'))).toBe(false);
    });

    test('refuses an unreadable configuration instead of falling back to another model', async () => {
        const { dir, service, input } = setup('');
        writeFileSync(join(dir, 'config.toml'), 'model = [\n');
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'configuration' });
        expect(existsSync(join(dir, 'args'))).toBe(false);
    });

    test('rejects an unsupported agent before starting it', async () => {
        const { service, input } = setup('');
        await expect(service.generate({ ...input, agentId: 'unsupported' })).rejects.toMatchObject({
            reason: 'unsupported',
        });
    });

    test('gives Claude the complete pinned comparison without tools', async () => {
        const { dir, service } = setup(
            JSON.stringify({ result: JSON.stringify({ title: 'Large change', body: 'Full description' }) })
        );
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(['git', ...args], {
                cwd: dir,
                env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
            });
            if (result.exitCode !== 0) throw new Error(result.stderr.toString());
            return result.stdout.toString().trim();
        };
        git('init');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        writeFileSync(join(dir, 'file'), 'before\n');
        git('add', 'file');
        git('commit', '-m', 'base');
        const before = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'file'), `${'large change\n'.repeat(100000)}final marker\n`);
        git('add', 'file');
        git('update-index', '--add', '--cacheinfo', `160000,${before},submodule`);
        git('config', 'diff.ignoreSubmodules', 'all');
        git('commit', '-m', 'large change');
        const after = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'file'), 'uncommitted work\n');
        expect(await service.generate({ agentId: 'claude', cwd: dir, base: before, head: after })).toEqual({
            title: 'Large change',
            body: 'Full description',
        });
        const prompt = readFileSync(join(dir, 'prompt'), 'utf8');
        expect(prompt).toContain('+final marker');
        expect(prompt).toContain(`+Subproject commit ${before}`);
        expect(prompt).not.toContain('uncommitted work');
        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toContain('--tools\n\n');
        expect(args).toContain('--strict-mcp-config');
        expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('uncommitted work\n');
    });

    test('gives Cursor a complete pinned comparison in an isolated workspace', async () => {
        const { dir, service } = setup(
            JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: JSON.stringify({ title: 'Large change', body: 'Full description' }),
            })
        );
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(['git', ...args], {
                cwd: dir,
                env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
            });
            if (result.exitCode !== 0) throw new Error(result.stderr.toString());
            return result.stdout.toString().trim();
        };
        git('init');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        writeFileSync(join(dir, 'file'), 'before\n');
        git('add', 'file');
        git('commit', '-m', 'base');
        const before = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'file'), `${'large change\n'.repeat(10000)}final marker\n`);
        git('add', 'file');
        git('update-index', '--add', '--cacheinfo', `160000,${before},submodule`);
        git('config', 'diff.ignoreSubmodules', 'all');
        git('commit', '-m', 'large change');
        const after = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'file'), 'uncommitted work\n');
        expect(await service.generate({ agentId: 'cursor', cwd: dir, base: before, head: after })).toEqual({
            title: 'Large change',
            body: 'Full description',
        });
        const prompt = readFileSync(join(dir, 'prompt'), 'utf8');
        expect(prompt).toContain('+final marker');
        expect(prompt).toContain(`+Subproject commit ${before}`);
        expect(prompt).not.toContain('uncommitted work');
        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toContain('--mode\nask\n');
        expect(args).toContain('--sandbox\nenabled\n');
        expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('uncommitted work\n');
    });

    test('rejects a Cursor comparison over its input limit rather than sending an excerpt', async () => {
        const { dir, service } = setup('');
        const git = (...args: string[]) => {
            const result = Bun.spawnSync(['git', ...args], {
                cwd: dir,
                env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
            });
            if (result.exitCode !== 0) throw new Error(result.stderr.toString());
            return result.stdout.toString().trim();
        };
        git('init');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        writeFileSync(join(dir, 'file'), 'base\n');
        git('add', 'file');
        git('commit', '-m', 'base');
        const before = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'file'), 'large comparison\n'.repeat(35000));
        git('add', 'file');
        git('commit', '-m', 'large');
        const after = git('rev-parse', 'HEAD');
        await expect(
            service.generate({ agentId: 'cursor', cwd: dir, base: before, head: after })
        ).rejects.toMatchObject({ reason: 'too_large' });
        expect(existsSync(join(dir, 'args'))).toBe(false);
    });

    test('rejects a malformed commit before starting the agent', async () => {
        const { dir, service, input } = setup('');
        await expect(service.generate({ ...input, base: 'a'.repeat(41) })).rejects.toMatchObject({ reason: 'failed' });
        expect(() => readFileSync(join(dir, 'args'))).toThrow();
    });

    test('rejects an empty description rather than publishing it', async () => {
        const { service, input } = setup(events(JSON.stringify({ title: 'Title', body: '  ' })));
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'failed' });
    });

    test('rejects a failed turn even when it printed an answer', async () => {
        const { service, input } = setup(
            `${events(JSON.stringify({ title: 'Title', body: 'Body' }))}\n{"type":"turn.failed"}`
        );
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'failed' });
    });

    test('returns the final description after more than 4 MiB of tool output', async () => {
        const toolEvent = JSON.stringify({
            type: 'item.completed',
            item: { type: 'command_execution', output: 'x'.repeat(1024) },
        });
        const { service, input } = setup(
            `${`${toolEvent}\n`.repeat(5000)}${events(JSON.stringify({ title: 'Large change', body: 'Full description' }))}`
        );
        expect(await service.generate(input)).toEqual({ title: 'Large change', body: 'Full description' });
    });

    test('skips an oversized tool event and still reads a failure after the answer', async () => {
        const toolEvent = JSON.stringify({
            type: 'item.completed',
            item: { type: 'command_execution', output: 'x'.repeat(5 * 1024 * 1024) },
        });
        const { service, input } = setup(
            `${toolEvent}\n${events(JSON.stringify({ title: 'Title', body: 'Body' }))}\n{"type":"turn.failed"}`
        );
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'failed' });
    });

    test('returns the answer after one oversized tool event', async () => {
        const toolEvent = JSON.stringify({
            type: 'item.completed',
            item: { type: 'command_execution', output: 'x'.repeat(5 * 1024 * 1024) },
        });
        const { service, input } = setup(`${toolEvent}\n${events(JSON.stringify({ title: 'Title', body: 'Body' }))}`);
        expect(await service.generate(input)).toEqual({ title: 'Title', body: 'Body' });
    });

    test('does not accept an earlier answer when an oversized terminal event cannot be read', async () => {
        const failure = JSON.stringify({ type: 'turn.failed', error: 'x'.repeat(5 * 1024 * 1024) });
        const { service, input } = setup(`${events(JSON.stringify({ title: 'Title', body: 'Body' }))}\n${failure}`);
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'failed' });
    });

    test('cancels a pending agent run', async () => {
        const { service, input } = setup('', 10);
        const controller = new AbortController();
        const running = service.generate({ ...input, signal: controller.signal });
        controller.abort();
        await expect(running).rejects.toBeDefined();
    });

    test('cancels a pending Claude comparison read', async () => {
        const { dir, service, input } = setup('');
        const git = join(dir, 'git');
        writeFileSync(git, '#!/bin/sh\nexec /bin/sleep 10\n');
        chmodSync(git, 0o755);
        const oldPath = process.env.PATH;
        process.env.PATH = `${dir}:${oldPath ?? ''}`;
        try {
            const controller = new AbortController();
            const running = service.generate({ ...input, agentId: 'claude', signal: controller.signal });
            await new Promise(resolve => setTimeout(resolve, 100));
            controller.abort();
            const outcome = await Promise.race([
                running.then(
                    () => 'answered',
                    () => 'cancelled'
                ),
                new Promise(resolve => setTimeout(() => resolve('still running'), 2000)),
            ]);
            expect(outcome).toBe('cancelled');
        } finally {
            process.env.PATH = oldPath;
        }
    });

    test('reports a timed out agent', async () => {
        const { dir, input } = setup('', 10);
        const service = new PullRequestDescriptions({
            target: async () => ({ program: join(dir, 'agent'), env: { PATH: '/usr/bin:/bin', CODEX_HOME: dir } }),
            timeoutMs: 50,
        });
        await expect(service.generate(input)).rejects.toMatchObject({ reason: 'timed_out' });
    });
});
