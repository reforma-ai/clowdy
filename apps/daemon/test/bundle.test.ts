import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
    type DaemonInfo,
    type Health,
    PROTOCOL_VERSION,
    ROUTES,
    type WorkflowRunDetail,
    type WorkflowRunsPage,
} from '@clowdy/protocol';

import { bundleDaemon } from '../scripts/bundle';
import { ToolBridge } from '../src/engine/acp/bridge';
import { FAKE_AGENT, tool } from './acp-helpers';
import { cleanTempDirs, makeRepo, tempDir } from './helpers';

const SYSTEM_SKILLS = resolve(import.meta.dir, '../../../packages/system-skills');

let out: string;

beforeAll(async () => {
    out = tempDir('clowdy-bundle');
    await bundleDaemon(out, '412');
});

afterAll(cleanTempDirs);

async function until<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const value = read();

        if (value !== undefined) return value;

        if (Date.now() > deadline) throw new Error('Timed out');

        await Bun.sleep(50);
    }
}

test('a bundled daemon runs on its own and reports the bundle version', async () => {
    const root = tempDir();
    const dataDir = join(root, 'data');
    const daemon = Bun.spawn([process.execPath, join(out, 'main.js')], {
        cwd: root,
        env: {
            PATH: process.env.PATH,
            HOME: root,
            CLOWDY_DATA_DIR: dataDir,
            CLOWDY_PROJECTS_DIR: join(root, 'projects'),
            CLOWDY_PERSONAL_DIR: join(root, 'personal'),
            CLOWDY_USER_SKILLS_DIRS: join(root, 'skills'),
            CLOWDY_SYSTEM_SKILLS_DIR: SYSTEM_SKILLS,
            CLOWDY_ENGINE: 'fake',
        },
        stdout: 'ignore',
        // A daemon that cannot start says why here.
        stderr: 'inherit',
    });

    try {
        const info = await until(() =>
            existsSync(join(dataDir, 'daemon.json'))
                ? (JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8')) as DaemonInfo)
                : undefined
        );
        const health = (await (await fetch(`http://127.0.0.1:${info.port}${ROUTES.health}`)).json()) as Health;

        expect(health).toMatchObject({ ok: true, protocol: PROTOCOL_VERSION, version: '412', pid: daemon.pid });

        await fetch(`http://127.0.0.1:${info.port}${ROUTES.shutdown}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${info.token}` },
        });
        expect(await daemon.exited).toBe(0);
    } finally {
        daemon.kill();
    }
});

test('the MCP server an agent starts sits beside main.js and runs on its own', async () => {
    const bridge = Bun.spawn([process.execPath, join(out, 'mcp-stdio.js')], {
        env: { PATH: process.env.PATH, CLOWDY_BRIDGE_URL: 'http://127.0.0.1:1', CLOWDY_BRIDGE_TOKEN: 'token' },
        stdin: 'pipe',
        stdout: 'pipe',
    });

    bridge.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`
    );
    await bridge.stdin.end();

    const [reply] = (await new Response(bridge.stdout).text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { id: number; result: { serverInfo: { name: string } } });

    expect(reply).toMatchObject({ id: 1, result: { serverInfo: { name: 'clowdy' } } });
});

test('the clowdy command an agent runs sits beside main.js, and the shim the bundled daemon writes runs it against a registered bridge', async () => {
    const bridge = new ToolBridge();

    try {
        const access = bridge.register(
            [{ ...tool('thread_list', async () => ({ threads: [] })), cli: {} }],
            new AbortController().signal
        );
        const env = { PATH: process.env.PATH, CLOWDY_CLI_URL: access.cli?.url, CLOWDY_CLI_AUTH: access.cli?.auth };
        const help = Bun.spawn([process.execPath, join(out, 'clowdy.js'), '--help'], {
            env,
            stdout: 'pipe',
            stderr: 'pipe',
        });

        expect(await help.exited).toBe(0);
        expect(await new Response(help.stdout).text()).toContain('thread list');

        // The daemon's own `installShim`, bundled into main.js, points the shim at the `clowdy.js` beside it.
        const root = tempDir();
        const dataDir = join(root, 'data');
        const daemon = Bun.spawn([process.execPath, join(out, 'main.js')], {
            cwd: root,
            env: {
                PATH: process.env.PATH,
                HOME: root,
                CLOWDY_DATA_DIR: dataDir,
                CLOWDY_PROJECTS_DIR: join(root, 'projects'),
                CLOWDY_PERSONAL_DIR: join(root, 'personal'),
                CLOWDY_USER_SKILLS_DIRS: join(root, 'skills'),
                CLOWDY_SYSTEM_SKILLS_DIR: SYSTEM_SKILLS,
                CLOWDY_ENGINE: 'fake',
            },
            stdout: 'ignore',
            stderr: 'inherit',
        });

        try {
            const info = await until(() =>
                existsSync(join(dataDir, 'daemon.json'))
                    ? (JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8')) as DaemonInfo)
                    : undefined
            );

            expect(readFileSync(join(dataDir, 'bin', 'clowdy'), 'utf8')).toContain(
                `'${join(realpathSync(out), 'clowdy.js')}' "$@"`
            );

            const list = Bun.spawn([join(dataDir, 'bin', 'clowdy'), 'thread', 'list'], {
                env,
                stdout: 'pipe',
                stderr: 'pipe',
            });

            expect(await list.exited).toBe(0);
            expect(await new Response(list.stdout).text()).toBe('{"threads":[]}\n');

            await fetch(`http://127.0.0.1:${info.port}${ROUTES.shutdown}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${info.token}` },
            });
            expect(await daemon.exited).toBe(0);
        } finally {
            daemon.kill();
        }
    } finally {
        bridge.stop();
    }
});

test('a bundled daemon carries the QuickJS sandbox in main.js, and an agent in it runs a workflow with clowdy workflow run', async () => {
    // The WASM is a string inside the bundle (the single-file variant of QuickJS, a module's magic number `\0asm` written out in it): nothing but the three scripts and the local backend's entry is
    // shipped beside it. A boolean is compared, so that a failure does not print the megabytes of the bundle.
    expect(readdirSync(out).sort()).toEqual(['backend.js', 'clowdy.js', 'main.js', 'mcp-stdio.js']);
    expect(readFileSync(join(out, 'main.js'), 'utf8').includes('\\x00asm')).toBe(true);

    const root = tempDir();
    const dataDir = join(root, 'data');
    const repo = makeRepo(root);

    // A script kept in the project, and an agent of the daemon's own that runs each line of its prompt as a directive: `shell` is its shell tool, `say` its answer.
    mkdirSync(join(repo, '.clowdy', 'workflows'), { recursive: true });
    writeFileSync(
        join(repo, '.clowdy', 'workflows', 'probe.js'),
        "export const meta = { name: 'probe', description: 'Two workers of a bundled daemon' };\nreturn await parallel([() => agent('say bundled-one'), () => agent('say bundled-two')]);\n"
    );
    mkdirSync(join(root, '.clowdy'), { recursive: true });
    writeFileSync(
        join(root, '.clowdy', 'agents.json'),
        JSON.stringify({
            agents: [{ id: 'fake-acp', name: 'Fake ACP', command: process.execPath, args: [FAKE_AGENT] }],
        })
    );

    const daemon = Bun.spawn([process.execPath, join(out, 'main.js')], {
        cwd: root,
        env: {
            PATH: process.env.PATH,
            HOME: root,
            CLOWDY_DATA_DIR: dataDir,
            CLOWDY_PROJECTS_DIR: join(root, 'projects'),
            CLOWDY_PERSONAL_DIR: join(root, 'personal'),
            CLOWDY_USER_SKILLS_DIRS: join(root, 'skills'),
            CLOWDY_SYSTEM_SKILLS_DIR: SYSTEM_SKILLS,
            CLOWDY_ENGINE: 'fake-acp',
        },
        stdout: 'ignore',
        stderr: 'inherit',
    });

    try {
        const info = await until(() =>
            existsSync(join(dataDir, 'daemon.json'))
                ? (JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8')) as DaemonInfo)
                : undefined
        );
        const base = `http://127.0.0.1:${info.port}`;
        const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' };
        const send = async (type: string, fields: Record<string, unknown>) => {
            const result = (await (
                await fetch(`${base}${ROUTES.commands}`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ requestId: crypto.randomUUID(), type, ...fields }),
                })
            ).json()) as { ok: boolean; data?: any; error?: { message: string } };

            expect({ type, ok: result.ok, error: result.error?.message }).toEqual({ type, ok: true, error: undefined });

            return result.data;
        };
        const { project } = await send('project.add', { folders: [repo] });
        const { chat } = await send('chat.create', { projectId: project.id });

        // The agent's shell starts the run, as an agent's shell tool would.
        await send('chat.send', { chatId: chat.id, text: 'shell clowdy workflow run --name probe' });

        const listed = await untilAsync(async () => {
            const page = (await (
                await fetch(`${base}${ROUTES.projectWorkflowRuns(project.id)}`, { headers })
            ).json()) as WorkflowRunsPage;

            return page.runs.length > 0 ? page : undefined;
        }, 30_000);
        const detail = await untilAsync(async () => {
            const found = (await (
                await fetch(`${base}${ROUTES.workflowRun(listed.runs[0].id)}`, { headers })
            ).json()) as WorkflowRunDetail;

            return found.run.state === 'succeeded' || found.run.state === 'failed' ? found : undefined;
        }, 60_000);

        expect(detail.run).toMatchObject({ name: 'probe', state: 'succeeded', result: ['bundled-one', 'bundled-two'] });
        expect(detail.calls.map(call => [call.index, call.state, call.result])).toEqual([
            [0, 'succeeded', 'bundled-one'],
            [1, 'succeeded', 'bundled-two'],
        ]);

        await fetch(`${base}${ROUTES.shutdown}`, { method: 'POST', headers });
        expect(await daemon.exited).toBe(0);
    } finally {
        daemon.kill();
    }
}, 120_000);

/** Like `until`, for a read that is asynchronous. */
async function untilAsync<T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const value = await read();

        if (value !== undefined) return value;

        if (Date.now() > deadline) throw new Error('Timed out');

        await Bun.sleep(100);
    }
}
