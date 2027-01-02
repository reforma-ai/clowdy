import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { defaultAutopilotPolicy, PROTOCOL_VERSION, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { flagsOf } from '../src/cli/args';
import { EXAMPLES } from '../src/cli/clowdy';
import { parseGitCommitInvocation } from '../src/cli/git-wrapper';
import { CLI_ENTRY, installShim } from '../src/cli/shim';
import { writeGitAutoSync, writeMemorySettings } from '../src/db/appSettings';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { appendItem, cutStream, updateItem } from '../src/domain/items';
import { ToolBridge } from '../src/engine/acp/bridge';
import { infoPath } from '../src/instance';
import { automationReplyTool } from '../src/runs/automation-cloud-tools';
import { automationStepToolDefinitions } from '../src/runs/automation-tools';
import { imageTools } from '../src/runs/image-tools';
import { memoryTools } from '../src/runs/memory-tools';
import { planUpdateTool } from '../src/runs/plan-tool';
import { lastTurnText } from '../src/runs/threads';
import { toolsFor } from '../src/runs/tools';
import { worktreeNameTool } from '../src/runs/worktree-tools';
import { collect, FAKE_AGENT, PROTOCOLS, rig, textOf, tool } from './acp-helpers';
import {
    cleanTempDirs,
    git,
    latch,
    messageOf,
    REAL_GIT,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    waitFor,
} from './helpers';

import type { Chat } from '@clowdy/protocol';
import type { CliTool } from '../src/cli/args';
import type { Shim } from '../src/cli/shim';
import type { ToolDefinition } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];
const bridges: ToolBridge[] = [];

afterEach(async () => {
    bridges.splice(0).forEach(bridge => bridge.stop());
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

describe('local terminal CLI', () => {
    test('lists Spaces and starts a new chat through the generated launcher without session credentials', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const project = h.openRepo();
        h.ok('agent.add', { id: 'local-fixture', name: 'Fixture', command: process.execPath, args: [FAKE_AGENT] });
        const launcher = installShim(h.config.dataDir);
        const invoke = (args: string[]) =>
            run(process.platform === 'win32' ? [process.execPath, CLI_ENTRY, ...args] : [launcher.command, ...args], {
                env: { CLOWDY_DATA_DIR: h.config.dataDir, HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' },
            });

        const list = await invoke(['spaces', '--json']);
        expect(list.code).toBe(0);
        expect(JSON.parse(list.stdout).result).toContainEqual({ id: project.id, name: 'repo' });

        const completed = await invoke([
            'run',
            '--space',
            project.id,
            '--agent',
            'local-fixture',
            '--prompt',
            'say Headless fixture finished',
            '--events',
        ]);
        expect(completed.stderr).toBe('');
        expect(completed.code).toBe(0);
        const events = completed.stdout
            .trim()
            .split('\n')
            .map(line => JSON.parse(line));
        const started = events[0];
        expect(started).toMatchObject({ type: 'started' });
        expect(events.some(event => event.type === 'item' && event.item.runId === started.runId)).toBe(true);
        const reply = lastTurnText(h.store.db, started.runId);
        expect(reply).toMatch(/\S/);
        expect(events.at(-1)).toMatchObject({
            type: 'result',
            ok: true,
            result: {
                chatId: started.chatId,
                runId: started.runId,
                status: 'succeeded',
                text: reply,
            },
        });
        expect(getChat(h.store.db, started.chatId)).toMatchObject({ projectId: project.id });

        const timedOut = await invoke([
            'run',
            '--space',
            project.id,
            '--agent',
            'local-fixture',
            '--prompt',
            'sleep 2000\nsay After timeout',
            '--timeout',
            '1',
            '--json',
        ]);
        expect(timedOut.code).toBe(1);
        const failed = JSON.parse(timedOut.stdout);
        expect(failed).toMatchObject({ ok: false, error: { message: expect.stringContaining('Timed out') } });
        await waitFor(() => h.run(failed.runId).status === 'succeeded', 'the run after the terminal stopped waiting');
    });

    test('separates local terminal commands from agent credentials and does not need a daemon for help', async () => {
        const invoke = (args: string[], env?: Record<string, string>) =>
            run([process.execPath, CLI_ENTRY, ...args], { env });
        expect((await invoke(['--help'])).stdout).toContain('run --space');
        expect((await invoke(['run', '--json'])).code).toBe(2);
        const denied = await invoke(['run', '--json'], { CLOWDY_CLI_AUTH: 'fixture-credential' });
        expect(denied.code).toBe(1);
        expect(JSON.parse(denied.stdout)).toMatchObject({ ok: false, error: { code: 'refused' } });
        for (const name of ['status', 'wait', 'send']) {
            expect((await invoke([name, '--help'])).code).toBe(0);
            expect((await invoke([name, '--json'], { CLOWDY_CLI_AUTH: 'fixture-credential' })).code).toBe(1);
        }
    });

    test('starts a detached chat and reads its status and result from separate processes', async () => {
        const gate = latch();
        const h = await startHarness({}, { engines: scriptEngines(new ScriptEngine(held(gate, 'Detached reply'))) });
        harnesses.push(h);
        const project = h.openRepo();
        const other = h.openRepo('other');
        const launcher = installShim(h.config.dataDir);
        const invoke = (...args: string[]) =>
            run(process.platform === 'win32' ? [process.execPath, CLI_ENTRY, ...args] : [launcher.command, ...args], {
                env: { CLOWDY_DATA_DIR: h.config.dataDir },
            });
        const started = await invoke(
            'run',
            '--space',
            project.id,
            '--agent',
            'fake',
            '--prompt',
            'Go',
            '--detach',
            '--json'
        );
        expect(started.code).toBe(0);
        const { result: ids } = JSON.parse(started.stdout);
        expect(ids).toEqual({ chatId: expect.any(String), runId: expect.any(String) });
        await waitFor(() => h.run(ids.runId).status === 'running', 'the detached run to start');

        const target = ['--space', project.id, '--chat', ids.chatId];
        const status = await invoke('status', ...target, '--json');
        expect(status.code).toBe(0);
        expect(JSON.parse(status.stdout)).toEqual({ ok: true, result: { ...ids, status: 'running' } });
        expect((await invoke('wait', '--space', other.id, '--chat', ids.chatId, '--json')).code).toBe(1);
        const timedOut = await invoke('wait', ...target, '--timeout', '1', '--json');
        expect(timedOut.code).toBe(1);
        expect(JSON.parse(timedOut.stdout)).toMatchObject({ ok: false, ...ids, status: 'running' });

        gate.release();
        await waitFor(() => h.run(ids.runId).status === 'succeeded', 'the detached run to finish');
        const collected = await invoke('wait', ...target, '--events');
        expect(collected.code).toBe(0);
        expect(
            collected.stdout
                .trim()
                .split('\n')
                .map(line => JSON.parse(line))
        ).toEqual([
            { type: 'started', ...ids },
            { type: 'status', status: 'succeeded' },
            { type: 'result', ok: true, result: { ...ids, status: 'succeeded', text: 'Detached reply' } },
        ]);
    });

    test('continues the same chat and waits for the follow-up reply without queueing into a busy run', async () => {
        const gate = latch();
        const engine = new ScriptEngine(async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            if (number === 1) await gate.wait(signal);
            const reply = `Reply ${number}`;
            yield { type: 'text', delta: reply, done: true };
            yield { type: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const invoke = (...args: string[]) =>
            run([process.execPath, CLI_ENTRY, ...args], { env: { CLOWDY_DATA_DIR: h.config.dataDir } });
        const first = await invoke(
            'run',
            '--space',
            project.id,
            '--agent',
            'fake',
            '--prompt',
            'First',
            '--detach',
            '--json'
        );
        expect(first.code).toBe(0);
        const { result: ids } = JSON.parse(first.stdout);
        await waitFor(() => h.run(ids.runId).status === 'running', 'the first turn to start');
        const target = ['--space', project.id, '--chat', ids.chatId];

        const refused = await invoke('send', ...target, '--prompt', 'Do not queue this', '--json');
        expect(refused.code).toBe(1);
        expect(JSON.parse(refused.stdout)).toMatchObject({
            ok: false,
            chatId: ids.chatId,
            error: { message: 'Wait for the chat to finish before sending another message' },
        });
        expect(getChat(h.store.db, ids.chatId)?.queue ?? []).toEqual([]);

        gate.release();
        const waited = await invoke('wait', ...target, '--json');
        expect(waited.code).toBe(0);
        expect(JSON.parse(waited.stdout).result.text).toBe('Reply 1');

        const sent = await invoke('send', ...target, '--prompt', 'Second', '--events');
        expect(sent.code).toBe(0);
        const events = sent.stdout
            .trim()
            .split('\n')
            .map(line => JSON.parse(line));
        expect(events[0]).toEqual({ type: 'started', ...ids });
        expect(events.at(-1)).toEqual({
            type: 'result',
            ok: true,
            result: { ...ids, status: 'succeeded', text: 'Reply 2' },
        });
        expect(h.run(ids.runId).result).toBe('Reply 2');

        const detached = await invoke('send', ...target, '--prompt', 'Third', '--detach', '--json');
        expect(detached.code).toBe(0);
        expect(JSON.parse(detached.stdout)).toEqual({ ok: true, result: ids });
        const third = await invoke('wait', ...target, '--json');
        expect(third.code).toBe(0);
        expect(JSON.parse(third.stdout).result.text).toBe('Reply 3');

        const userMessages = listItems(h.store.db, ids.runId, 0).flatMap(item =>
            item.body.kind === 'user' ? [item.body.text] : []
        );
        expect(userMessages).toEqual(['First', 'Second', 'Third']);
    });

    test.skipIf(process.platform === 'win32')('starts Desktop only for an unavailable daemon', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const project = h.openRepo();
        const dataDir = tempDir();
        const desktop = join(dataDir, 'Desktop app');
        const starts = join(dataDir, 'starts');
        writeFileSync(
            desktop,
            [
                '#!/bin/sh',
                'set -eu',
                '[ "$#" -eq 1 ] && [ "$1" = "--start-cli-daemon" ] || exit 1',
                '[ -z "${CLOWDY_CLI_DESKTOP-}${ELECTRON_RUN_AS_NODE-}" ] || exit 1',
                'printf "start\\n" >> "$CLOWDY_DATA_DIR/starts"',
                'cp "$FIXTURE_DAEMON_INFO" "$CLOWDY_DATA_DIR/daemon.json"',
                'printf "Desktop startup log\\n"',
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        const env = {
            CLOWDY_DATA_DIR: dataDir,
            CLOWDY_CLI_DESKTOP: desktop,
            FIXTURE_DAEMON_INFO: infoPath(h.config.dataDir),
            ELECTRON_RUN_AS_NODE: '1',
        };
        const invoke = (args: string[], extra?: Record<string, string>) =>
            run([process.execPath, CLI_ENTRY, ...args], { env: { ...env, ...extra } });

        expect((await invoke(['spaces', '--help'])).code).toBe(0);
        expect((await invoke(['run', '--json'])).code).toBe(2);
        expect((await invoke(['spaces', '--json'], { CLOWDY_CLI_AUTH: 'session' })).code).toBe(1);
        expect(existsSync(starts)).toBe(false);

        for (const _phase of ['cold', 'warm']) {
            const result = await invoke(['spaces', '--json']);
            expect(result.code).toBe(0);
            expect(result.stderr).toBe('');
            expect(JSON.parse(result.stdout).result).toContainEqual({ id: project.id, name: 'repo' });
            expect(readFileSync(starts, 'utf8')).toBe('start\n');
        }
    });

    test('does not start Desktop when a live daemon uses a different protocol', async () => {
        const pid = process.pid;
        const startedAt = Date.now();
        const dataDir = tempDir();
        const daemon = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () => Response.json({ ok: true, pid, startedAt, protocol: PROTOCOL_VERSION + 1 }),
        });
        try {
            writeFileSync(infoPath(dataDir), JSON.stringify({ token: 'fixture', pid, startedAt, port: daemon.port }));
            const result = await run([process.execPath, CLI_ENTRY, 'spaces', '--json'], {
                env: { CLOWDY_DATA_DIR: dataDir, CLOWDY_CLI_DESKTOP: join(dataDir, 'missing-desktop') },
            });
            expect(result.code).toBe(4);
            expect(JSON.parse(result.stdout)).toMatchObject({
                ok: false,
                error: { code: 'unreachable', message: expect.stringContaining('different protocol versions') },
            });
        } finally {
            daemon.stop(true);
        }
    });

    test('reports a launch failure through the local CLI result', async () => {
        const dataDir = tempDir();
        const result = await run([process.execPath, CLI_ENTRY, 'spaces', '--json'], {
            env: { CLOWDY_DATA_DIR: dataDir, CLOWDY_CLI_DESKTOP: join(dataDir, 'missing-desktop') },
        });
        expect(result.code).toBe(4);
        expect(JSON.parse(result.stdout)).toMatchObject({
            ok: false,
            error: { code: 'unreachable', message: expect.stringContaining('Could not start the local Clowdy daemon') },
        });
    });
});

interface Ran {
    code: number;
    stdout: string;
    stderr: string;
}

/** Runs `argv` and collects what it printed. `stdin` is text to pipe in, `'ignore'` an empty one, `'open'` a pipe nobody writes to or closes. */
async function run(
    argv: string[],
    {
        env = {},
        cwd,
        stdin = 'ignore',
    }: { env?: Record<string, string | undefined>; cwd?: string; stdin?: string | 'ignore' | 'open' } = {}
): Promise<Ran> {
    const child = Bun.spawn(argv, {
        cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
        stdin: stdin === 'ignore' ? 'ignore' : stdin === 'open' ? 'pipe' : new TextEncoder().encode(stdin),
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    return { code, stdout, stderr };
}

/** A tool that is also a shell command. */
function command(name: string, execute: ToolDefinition['execute'], positional?: string[]): ToolDefinition {
    return { ...tool(name, execute), cli: positional ? { positional } : {} };
}

/** A script that says `say`, then holds until `gate` is released (or the run is stopped), then ends. */
function held(gate: ReturnType<typeof latch>, say = 'working'): Script {
    return async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'text', delta: say, done: true };
        await gate.wait(signal);
        yield { type: 'done', result: say };
    };
}

describe('the shim', () => {
    test("is a POSIX script that runs the CLI with the daemon's Bun, kept out of the project's bunfig.toml and .env, and rewritten only when it changed", () => {
        const dataDir = tempDir();
        const shim = installShim(dataDir, { platform: 'darwin' });
        const file = join(dataDir, 'bin', 'clowdy');

        expect(shim).toEqual({ dir: join(dataDir, 'bin'), command: file });
        expect(readFileSync(file, 'utf8')).toBe(
            [
                '#!/bin/sh',
                '# The clowdy command of the Clowdy daemon, written again at every start: do not edit',
                `exec '${process.execPath}' --no-env-file '--config=${join(dataDir, 'bin', 'bunfig.toml')}' '${CLI_ENTRY}' "$@"`,
                '',
            ].join('\n')
        );
        expect(statSync(file).mode & 0o777).toBe(0o755);
        expect(readFileSync(join(dataDir, 'bin', 'bunfig.toml'), 'utf8')).toBe('');
        expect(existsSync(join(dataDir, 'bin', 'clowdy.cmd'))).toBe(false);

        // The same content is left alone (a rename would give the file a new inode); a changed file or mode is put back.
        const { ino } = statSync(file);

        installShim(dataDir, { platform: 'darwin' });
        expect(statSync(file).ino).toBe(ino);

        writeFileSync(file, '#!/bin/sh\necho stale\n');
        chmodSync(file, 0o644);
        installShim(dataDir, { platform: 'darwin' });
        expect(readFileSync(file, 'utf8')).toContain(CLI_ENTRY);
        expect(statSync(file).mode & 0o777).toBe(0o755);

        const moved = installShim(dataDir, { platform: 'darwin', entry: '/elsewhere/clowdy.js' });

        expect(readFileSync(moved.command, 'utf8')).toContain('\'/elsewhere/clowdy.js\' "$@"');
    });

    test('on Windows is also a .cmd beside the script, with % written twice', () => {
        const dataDir = tempDir();
        const shim = installShim(dataDir, {
            platform: 'win32',
            runtime: 'C:\\Program Files\\Clowdy\\bun.exe',
            entry: 'C:\\Users\\Jo 100%\\clowdy.js',
        });

        expect(shim.command).toBe(join(dataDir, 'bin', 'clowdy.cmd'));
        expect(readFileSync(shim.command, 'utf8')).toBe(
            [
                '@echo off',
                'rem The clowdy command of the Clowdy daemon, written again at every start: do not edit',
                `"C:\\Program Files\\Clowdy\\bun.exe" --no-env-file "--config=${join(dataDir, 'bin', 'bunfig.toml')}" "C:\\Users\\Jo 100%%\\clowdy.js" %*`,
                '',
            ].join('\r\n')
        );
        expect(existsSync(join(dataDir, 'bin', 'clowdy'))).toBe(true);
    });

    test("works from folders with spaces, quotes and dollars, passes every argument as it is, and keeps the project's config and .env out", async () => {
        const dataDir = join(tempDir(), 'Application Support', 'it\'s "Clowdy" $HOME');
        const entry = join(tempDir(), 'my "cli" folder\'s $PATH', 'echo.ts');
        const project = tempDir();

        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(
            entry,
            'console.log(JSON.stringify({ args: process.argv.slice(2), dotenv: process.env.FROM_DOTENV ?? null, cwd: process.cwd() }));\n'
        );
        writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
        writeFileSync(join(project, 'preload.ts'), 'console.log("the project preload ran");\n');
        writeFileSync(join(project, '.env'), 'FROM_DOTENV=1\n');

        const shim = installShim(dataDir, { entry });
        const args = ['a b', "it's", '"quoted"', '$HOME', '', '--json'];
        const ran = await run([shim.command, ...args], { cwd: project });

        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(JSON.parse(ran.stdout)).toEqual({
            args,
            dotenv: null,
            cwd: expect.stringContaining(project.split('/').at(-1) as string),
        });
    });

    test('really runs the CLI, from the PATH, against a registered bridge, and a large output arrives whole', async () => {
        const shim = installShim(tempDir());
        const bridge = new ToolBridge();
        const big = 'x'.repeat(2_000_000);

        bridges.push(bridge);

        const access = bridge.register(
            [
                command('thread_list', async () => ({ threads: [] })),
                command('thread_log', async () => big, ['thread']),
                command('thread_output', async () => ({ text: big }), ['thread']),
            ],
            new AbortController().signal
        );
        const env = {
            PATH: `${shim.dir}${delimiter}${process.env.PATH}`,
            CLOWDY_CLI_URL: access.cli?.url,
            CLOWDY_CLI_AUTH: access.cli?.auth,
        };

        const help = await run(['sh', '-c', 'clowdy --help'], { env });

        expect(help.code).toBe(0);
        expect(help.stdout).toContain('Usage: clowdy <group> <command>');
        expect(help.stdout).toContain('thread list');

        expect(await run(['sh', '-c', 'clowdy thread list'], { env })).toEqual({
            code: 0,
            stdout: '{"threads":[]}\n',
            stderr: '',
        });

        const log = await run([shim.command, 'thread', 'log', 'cht_1'], { env });

        expect(log.code).toBe(0);
        expect(log.stdout.length).toBe(big.length + 1);

        const output = await run([shim.command, 'thread', 'output', 'cht_1', '--json'], { env });

        expect(output.code).toBe(0);
        expect(JSON.parse(output.stdout)).toEqual({ ok: true, result: { text: big } });

        // A reader that stops early does not hang the command.
        const head = await run(['sh', '-c', 'clowdy thread log cht_1 | head -c 5'], { env });

        expect(head.stdout).toBe('xxxxx');
    });

    test("waits for a call that stays silent longer than Bun's idle limit of a request, as a long thread wait does", async () => {
        const shim = installShim(tempDir());
        const bridge = new ToolBridge();

        bridges.push(bridge);

        const access = bridge.register(
            [
                command('thread_wait', async () => {
                    await Bun.sleep(10_000);

                    return 'rested';
                }, ['thread']),
            ],
            new AbortController().signal
        );
        // Bun gives up on a request whose connection is silent for its idle limit: 5 minutes by default, under the 10 minutes a wait may take. One
        // second here, which its coarse timer turns into about 8.
        const env = {
            CLOWDY_CLI_URL: access.cli?.url,
            CLOWDY_CLI_AUTH: access.cli?.auth,
            BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1',
        };

        expect(await run([shim.command, 'thread', 'wait', 'cht_1'], { env })).toEqual({
            code: 0,
            stdout: 'rested\n',
            stderr: '',
        });
    }, 30_000);
});

describe("clowdy in an agent's shell, against a daemon", () => {
    /**
     * A daemon whose chat "Plan the release" holds its first turn, with that orchestrator's real tools registered on a real bridge the way a session
     * registers them, and the shim the daemon wrote at start first on the shell's `PATH`.
     */
    async function setup(worktree = false) {
        const routes: [string, Script][] = [];
        const engine = new ScriptEngine(async function* (turn) {
            const route = routes.find(([ending]) => messageOf(turn.options.prompt).endsWith(ending));

            if (route) {
                yield* route[1](turn);

                return;
            }

            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'done', result: 'Done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });

        harnesses.push(h);

        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { store, runs, threads } = h.daemon.services;
        const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
        const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
        const on = (ending: string, script: Script) => routes.push([ending, script]);
        const { chat } = (
            worktree
                ? await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'new' } })
                : h.ok('chat.create', { projectId: project.id })
        ) as { chat: Chat };

        on('Plan the release', held(latch()));
        h.ok('chat.send', { chatId: chat.id, text: 'Plan the release' });
        await waitFor(
            () => chatOf(chat.id).orchestratorRunId && runOf(chat.id).status === 'running',
            'the parent to run'
        );

        const parent = runOf(chat.id);
        const bridge = new ToolBridge();

        bridges.push(bridge);

        const tools = toolsFor(toolDeps(h.daemon.services), parent, runs.modeOf(parent));
        const access = bridge.register(tools, new AbortController().signal);
        const shimDir = join(h.config.dataDir, 'bin');
        const env = {
            PATH: `${shimDir}${delimiter}${process.env.PATH}`,
            CLOWDY_CLI_URL: access.cli?.url,
            CLOWDY_CLI_AUTH: access.cli?.auth,
        };
        /** Runs `script` as the agent's shell would, in the project's folder. */
        const shell = (
            script: string,
            options: { env?: Record<string, string | undefined>; stdin?: string | 'ignore' | 'open' } = {}
        ) => run(['sh', '-c', script], { cwd: project.path, ...options, env: { ...env, ...options.env } });
        const json = async (script: string) => {
            const ran = await shell(script);

            expect({ script, code: ran.code, stderr: ran.stderr }).toEqual({ script, code: 0, stderr: '' });

            return JSON.parse(ran.stdout);
        };

        const full = async (script: string) =>
            (await json(script.replace(/clowdy task (create|update|comment)\b/, '$& --json'))).result;

        return {
            h,
            backend,
            project,
            engine,
            store,
            chat: chatOf(chat.id),
            tools,
            access,
            bridge,
            env,
            parent,
            chatOf,
            runOf,
            on,
            shell,
            json,
            full,
        };
    }

    test('coordinates notes and expiry through the shim', async () => {
        const { project, shell, json, chat } = await setup();
        const nested = join(project.path, 'nested');
        mkdirSync(nested);
        const posted = await shell(`cd ${JSON.stringify(nested)} && clowdy board post "Editing shared config"`);
        expect(posted).toMatchObject({ code: 0, stdout: '', stderr: '' });
        expect((await json('clowdy board list --json')).result.notes).toMatchObject([
            {
                text: 'Editing shared config',
                cwd: nested,
                chatId: chat.id,
                title: chat.title,
                state: 'working',
            },
        ]);
        const now = Date.now;
        try {
            Date.now = () => now() + 1_800_000;
            expect((await json('clowdy board list --json')).result.notes).toEqual([]);
        } finally {
            Date.now = now;
        }
        expect((await shell('clowdy board post ""')).code).toBe(1);
    });

    test('truncates long notes without splitting Unicode characters', async () => {
        const { json } = await setup();
        const posted = await json(`clowdy board post "${'😀'.repeat(281)}" --json`);
        expect(posted.result).toMatchObject({ text: '😀'.repeat(280), truncated: true });
        const { truncated: _truncated, ...note } = posted.result;
        expect((await json('clowdy board list --json')).result.notes).toEqual([note]);
    });

    test('keeps a note of exactly 280 Unicode code points without marking it truncated', async () => {
        const { json } = await setup();
        const posted = await json(`clowdy board post "${'😀'.repeat(280)}" --json`);
        expect(posted.result).toMatchObject({ text: '😀'.repeat(280) });
        expect(posted.result.truncated).toBeUndefined();
        expect((await json('clowdy board list --json')).result.notes).toEqual([posted.result]);
    });

    test('refuses an oversized note without publishing it', async () => {
        const { json, shell } = await setup();
        expect((await shell(`clowdy board post "${'x'.repeat(32769)}"`)).code).toBe(1);
        expect((await json('clowdy board list --json')).result.notes).toEqual([]);
    });

    test('keeps notes private to their space', async () => {
        const { shell, bridge, env, h, parent, project } = await setup();
        const otherAccess = bridge.register(
            toolsFor(toolDeps(h.daemon.services), { ...parent, projectId: 'prj_other' }, 'default'),
            new AbortController().signal
        );
        expect((await shell('clowdy board post "Space one"')).code).toBe(0);
        const other = await run(['clowdy', 'board', 'list', '--json'], {
            cwd: project.path,
            env: { ...env, CLOWDY_CLI_URL: otherAccess.cli?.url, CLOWDY_CLI_AUTH: otherAccess.cli?.auth },
        });
        expect(other.code).toBe(0);
        expect(JSON.parse(other.stdout).result.notes).toEqual([]);
    });

    test('removes expired notes even when nobody reads the board', async () => {
        const { shell, json } = await setup();
        const setTimer = globalThis.setTimeout;
        try {
            globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) =>
                setTimer(callback, delay === 1_800_000 ? 20 : delay, ...args)) as typeof setTimeout;
            expect((await shell('clowdy board post "Short-lived"')).code).toBe(0);
        } finally {
            globalThis.setTimeout = setTimer;
        }
        await Bun.sleep(50);
        expect((await json('clowdy board list --json')).result.notes).toEqual([]);
    });

    test('broadcasts worktree board notes through the shim and enforces the per-minute limit', async () => {
        const { h, engine, project, on, shell, json } = await setup();
        engine.steerAnswer = () => true;
        const peer = h.ok('chat.create', { projectId: project.id, title: 'Active peer' }).chat;
        on('Keep working', held(latch()));
        const peerSent = h.ok('chat.send', { chatId: peer.id, text: 'Keep working' });
        await waitFor(() => h.run(peerSent.runId).status === 'running', 'active peer running');

        const first = await shell('clowdy board post --broadcast "Protocol regenerated"');
        expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: '' });
        expect(JSON.parse(first.stdout)).toEqual({
            text: 'Protocol regenerated',
            broadcast: {
                worktree: project.path,
                delivered: [{ chatId: peer.id, title: 'Active peer', delivery: 'steered' }],
            },
        });

        const second = await json('clowdy board post "Build green again" --broadcast --json');
        expect(second.result.broadcast.delivered).toEqual([
            { chatId: peer.id, title: 'Active peer', delivery: 'steered' },
        ]);

        const third = await shell(`clowdy board post --broadcast "${'😀'.repeat(281)}"`);
        expect({ code: third.code, stderr: third.stderr }).toEqual({ code: 0, stderr: '' });
        expect(JSON.parse(third.stdout)).toMatchObject({
            text: '😀'.repeat(280),
            truncated: true,
            broadcast: {
                worktree: project.path,
                delivered: [{ chatId: peer.id, title: 'Active peer', delivery: 'steered' }],
            },
        });

        const fourth = await shell('clowdy board post --broadcast "Fourth notice"');
        expect(fourth.code).toBe(1);
        expect(fourth.stderr).toContain('Broadcast rate limit reached');

        expect((await json('clowdy board list --json')).result.notes.map((n: { text: string }) => n.text)).toEqual([
            'Protocol regenerated',
            'Build green again',
            '😀'.repeat(280),
        ]);
    });

    test('releases a lock after a terminated command exits', async () => {
        const { project, env, shell } = await setup();
        const marker = join(tempDir(), 'ready');
        const holder = Bun.spawn(
            [
                'clowdy',
                'with-lock',
                'tests',
                '--',
                'sh',
                '-c',
                'trap "exit 42" TERM; echo ready > "$1"; while :; do sleep 0.1; done',
                'sh',
                marker,
            ],
            { cwd: project.path, env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'pipe' }
        );
        await waitFor(() => existsSync(marker), 'lock holder starts');
        holder.kill('SIGTERM');
        const code = await holder.exited;
        const stderr = await new Response(holder.stderr).text();
        expect({ code, stderr }).toEqual({ code: 42, stderr: '' });
        expect((await shell('clowdy with-lock tests -- true')).code).toBe(0);
    });

    test('locks non-git callers by their canonical current directory', async () => {
        const { shell } = await setup();
        const dir = tempDir();
        const marker = join(tempDir(), 'ready');
        const holder = shell(
            `cd ${JSON.stringify(dir)} && clowdy with-lock tests -- sh -c 'echo ready > "$1"; sleep 2' sh ${JSON.stringify(marker)}`
        );
        await waitFor(() => existsSync(marker), 'non-git lock holder starts');
        expect((await shell(`cd ${JSON.stringify(dir)} && clowdy with-lock tests -- true`)).code).toBe(1);
        expect((await holder).code).toBe(0);
    });

    test('releases the lock when the local command cannot start', async () => {
        const { shell } = await setup();
        expect((await shell('clowdy with-lock tests -- clowdy-no-such-command')).code).toBe(1);
        expect((await shell('clowdy with-lock tests -- true')).code).toBe(0);
    });

    test('returns the shell status of a command killed by a signal', async () => {
        const { shell } = await setup();
        expect((await shell("clowdy with-lock tests -- sh -c 'kill -KILL $$'")).code).toBe(137);
        expect((await shell('clowdy with-lock tests -- true')).code).toBe(0);
    });

    test('allows only one simultaneous claimant of a lock', async () => {
        const { shell } = await setup();
        const results = await Promise.all([
            shell('clowdy with-lock tests -- sh -c "sleep 1"'),
            shell('clowdy with-lock tests -- sh -c "sleep 1"'),
        ]);
        expect(results.map(result => result.code).sort()).toEqual([0, 1]);
    });

    test('locks a worktree across nested callers and releases after a failed command', async () => {
        const { project, shell, bridge, env, h, parent } = await setup();
        const otherRun = { ...parent, id: 'run_other' };
        const otherAccess = bridge.register(
            toolsFor(toolDeps(h.daemon.services), otherRun, 'default'),
            new AbortController().signal
        );
        const nested = join(project.path, 'nested');
        const marker = join(tempDir(), 'ready');
        const other = join(tempDir(), 'other');
        mkdirSync(nested);
        git(project.path, 'worktree', 'add', '--detach', other, 'HEAD');
        const holder = shell(
            `clowdy with-lock tests -- sh -c 'echo ready > "$1"; sleep 2; echo output; exit 7' sh ${JSON.stringify(marker)}`
        );
        await waitFor(() => existsSync(marker), 'lock holder starts');
        const refused = await run(['clowdy', 'with-lock', 'tests', '--', 'true'], {
            cwd: nested,
            env: { ...env, CLOWDY_CLI_URL: otherAccess.cli?.url, CLOWDY_CLI_AUTH: otherAccess.cli?.auth },
        });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain('Lock tests is held by run');
        const separate = await shell(`cd ${JSON.stringify(other)} && clowdy with-lock tests -- sh -c 'echo separate'`);
        expect(separate).toEqual({ code: 0, stdout: 'separate\n', stderr: '' });
        expect(await holder).toEqual({ code: 7, stdout: 'output\n', stderr: '' });
        expect((await shell('clowdy with-lock tests -- true')).code).toBe(0);
    });

    test('reads a mentioned project chat in pages without waking it or disclosing another project', async () => {
        const { h, chat, chatOf, runOf, shell, json } = await setup();
        const target = h.ok('chat.create', { projectId: chat.projectId, title: 'Earlier decisions' }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'First question' });
        await waitFor(
            () =>
                chatOf(target.id).orchestratorRunId &&
                runOf(target.id).status === 'succeeded' &&
                // Written after the run has ended.
                chatOf(target.id).runTiming?.endedAt !== undefined,
            'target ends'
        );

        const targetRun = runOf(target.id);
        const question = appendItem(h.store, targetRun.id, {
            kind: 'question',
            questionId: 'question-1',
            title: 'Which architecture?',
            description: 'For this project',
            options: [{ id: 'local', label: 'Keep it local' }],
            answer: 'Keep it local',
        });
        const notice = appendItem(h.store, targetRun.id, {
            kind: 'user',
            text: '',
            from: {
                kind: 'threadNotice',
                threads: [{ chatId: 'thread-1', title: 'Review', outcome: 'finished', text: 'The design is feasible' }],
            },
        });
        appendItem(h.store, targetRun.id, { kind: 'reasoning', text: 'Private reasoning', done: true });
        appendItem(h.store, targetRun.id, {
            kind: 'tool',
            toolCallId: 'ignored',
            name: 'Example',
            input: 'Private input',
            state: 'done',
            output: 'Private output',
        });
        const last = appendItem(h.store, targetRun.id, { kind: 'assistant', text: 'Latest answer', done: true });
        h.ok('chat.setArchived', { chatId: target.id, archived: true });
        const archived = chatOf(target.id);
        const cursor = h.store.headCursor();
        const page = await json(`clowdy chat read ${target.id} --limit 1`);
        expect(page).toMatchObject({
            chatId: target.id,
            title: 'Earlier decisions',
            messages: [{ seq: last.seq, role: 'assistant', text: 'Latest answer', done: true }],
            nextBefore: last.seq,
        });
        const noticePage = await json(`clowdy chat read ${target.id} --before ${page.nextBefore} --limit 1`);
        expect(noticePage).toMatchObject({
            messages: [{ seq: notice.seq, source: { kind: 'threadNotice' } }],
            nextBefore: notice.seq,
        });
        const questionPage = await json(`clowdy chat read ${target.id} --before ${noticePage.nextBefore} --limit 1`);
        expect(questionPage).toMatchObject({
            messages: [{ seq: question.seq, role: 'question', answer: 'Keep it local' }],
            nextBefore: question.seq,
        });
        const earlier = await json(`clowdy chat read ${target.id} --before ${page.nextBefore}`);
        expect(earlier.messages[0]).toMatchObject({ role: 'user', text: 'First question' });
        expect(earlier.messages.slice(-2)).toMatchObject([
            {
                seq: question.seq,
                role: 'question',
                title: 'Which architecture?',
                description: 'For this project',
                options: [{ id: 'local', label: 'Keep it local' }],
                answer: 'Keep it local',
            },
            {
                seq: notice.seq,
                role: 'user',
                source: {
                    kind: 'threadNotice',
                    threads: [{ title: 'Review', outcome: 'finished', text: 'The design is feasible' }],
                },
            },
        ]);
        const all = await json(`clowdy chat read ${target.id}`);
        expect(all.messages).toEqual([...earlier.messages, ...page.messages]);
        expect(earlier).not.toHaveProperty('nextBefore');
        for (const hidden of ['Private reasoning', 'Private input', 'Private output']) {
            expect(JSON.stringify(all)).not.toContain(hidden);
        }
        expect(chatOf(target.id)).toEqual(archived);
        expect(h.store.headCursor()).toBe(cursor);

        const empty = h.ok('chat.create', { projectId: chat.projectId, title: 'Empty' }).chat as Chat;
        expect(await json(`clowdy chat read ${empty.id}`)).toEqual({ chatId: empty.id, title: 'Empty', messages: [] });
        const foreign = h.ok('chat.create', { projectId: h.openRepo('another').id, title: 'Private chat' })
            .chat as Chat;
        const denied = await shell(`clowdy chat read ${foreign.id}`);
        expect(denied.code).toBe(1);
        expect(denied.stderr).toContain('does not exist');
        expect(denied.stdout).not.toContain('Private chat');
        expect((await shell('clowdy chat read cht_missing')).code).toBe(1);
        expect((await shell(`clowdy chat read ${target.id} --limit 51`)).code).not.toBe(0);
    });

    test('continues an oversized encoded chat page without losing Unicode or escaped text', async () => {
        const { h, chat, chatOf, runOf, shell, json } = await setup();
        const target = h.ok('chat.create', { projectId: chat.projectId, title: 'Large' }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'Start' });
        await waitFor(
            () => chatOf(target.id).orchestratorRunId && runOf(target.id).status === 'succeeded',
            'target ends'
        );
        const text = '🙂"\\\n'.repeat(20_000);
        appendItem(h.store, runOf(target.id).id, { kind: 'assistant', text, done: true });
        const wrapped = await shell(`clowdy chat read ${target.id} --json`);
        expect(wrapped.code).toBe(0);
        expect(Buffer.byteLength(wrapped.stdout)).toBeLessThanOrEqual(32_768);
        let page = await json(`clowdy chat read ${target.id}`);
        let content = '';
        while (true) {
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(32_768);
            content += page.fragment;
            if (!page.nextCursor) break;
            page = await json(`clowdy chat read ${target.id} --cursor ${page.nextCursor}`);
        }
        expect(JSON.parse(content).messages.at(-1).text).toBe(text);
        expect((await shell(`clowdy chat read ${target.id} --cursor invalid`)).code).toBe(1);
    });

    test('rejects a fragmented page after the source item changes or is replaced', async () => {
        const { h, chat, chatOf, runOf, shell, json } = await setup();
        const target = h.ok('chat.create', { projectId: chat.projectId }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'Start' });
        await waitFor(
            () => chatOf(target.id).orchestratorRunId && runOf(target.id).status === 'succeeded',
            'target ends'
        );
        const run = runOf(target.id);
        const body = { kind: 'assistant' as const, text: 'x'.repeat(60_000), done: true };
        const item = appendItem(h.store, run.id, body);
        const first = await json(`clowdy chat read ${target.id}`);
        updateItem(h.store, run.id, item.seq, { ...body, text: `${body.text}changed` });
        const changed = await shell(`clowdy chat read ${target.id} --cursor ${first.nextCursor}`);
        expect(changed.code).toBe(1);
        updateItem(h.store, run.id, item.seq, body);
        cutStream(h.store, run, item.seq);
        appendItem(h.store, run.id, body);
        const replaced = await shell(`clowdy chat read ${target.id} --cursor ${first.nextCursor}`);
        expect(replaced.code).toBe(1);
    });

    test('finds and reads a bounded field in an archived chat through a selected answer', async () => {
        const { h, chat, chatOf, runOf, shell, json } = await setup();
        const target = h.ok('chat.create', { projectId: chat.projectId, title: 'History' }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'Start' });
        await waitFor(
            () => chatOf(target.id).orchestratorRunId && runOf(target.id).status === 'succeeded',
            'target ends'
        );
        const run = runOf(target.id);
        const body = {
            kind: 'assistant' as const,
            text: `${'🙂'.repeat(9000)}needle${'x'.repeat(113)}🙂${'x'.repeat(10000)}`,
            done: true,
        };
        const selected = appendItem(h.store, run.id, body);
        appendItem(h.store, run.id, { kind: 'assistant', text: 'later-only assistant', done: true });
        appendItem(h.store, run.id, { kind: 'reasoning', text: 'hidden-only', done: true });
        h.ok('chat.setArchived', { chatId: target.id, archived: true });
        const before = h.store.headCursor();
        const result = await json(`clowdy chat find ${target.id} --text needle --through ${selected.id}`);
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ item: selected.id, field: '/text', offset: 18000 });
        expect(result.matches[0].excerpt).toBe(`needle${'x'.repeat(113)}`);
        const { field, offset, hash } = result.matches[0];
        const piece = await json(
            `clowdy chat field ${target.id} --item ${selected.id} --field ${field} --offset ${offset} --hash ${hash} --through ${selected.id}`
        );
        expect(piece.text.startsWith('needle')).toBe(true);
        expect(piece.nextOffset).toBe(offset + 4000);
        expect(Buffer.byteLength(JSON.stringify(piece))).toBeLessThan(32_768);
        expect(
            (await json(`clowdy chat find ${target.id} --text later-only --through ${selected.id}`)).matches
        ).toEqual([]);
        expect((await json(`clowdy chat find ${target.id} --text hidden-only`)).matches).toEqual([]);
        expect((await json(`clowdy chat find ${target.id} --text assistant`)).matches).toMatchObject([
            { field: '/text', excerpt: 'assistant' },
        ]);
        const liveField = await json(
            `clowdy chat field ${target.id} --item ${selected.id} --field /text --offset 18000`
        );
        expect(liveField.text.startsWith('needle')).toBe(true);
        const liveHistory = await json(`clowdy chat read ${target.id} --limit 1`);
        expect(liveHistory.messages.some((message: { text?: string }) => message.text === 'later-only assistant')).toBe(
            true
        );
        expect(h.store.headCursor()).toBe(before);
        const other = h.ok('chat.create', { projectId: h.openRepo('private-find').id, title: 'Private' }).chat as Chat;
        expect((await shell(`clowdy chat find ${other.id} --text needle`)).code).toBe(1);
        expect((await shell(`clowdy chat field ${other.id} --item ${selected.id} --field ${field}`)).code).toBe(1);
        updateItem(h.store, run.id, selected.seq, { ...body, text: `${body.text} changed` });
        expect(
            (await shell(`clowdy chat field ${target.id} --item ${selected.id} --field ${field} --hash ${hash}`)).code
        ).toBe(1);
        cutStream(h.store, run, selected.seq);
        appendItem(h.store, run.id, body);
        expect((await shell(`clowdy chat read ${target.id} --through ${selected.id}`)).code).toBe(1);
    });

    test('validates the handoff checkpoint across archive and in-place changes', async () => {
        const { h, chat, chatOf, runOf, shell, json } = await setup();
        const target = h.ok('chat.create', { projectId: chat.projectId, title: 'Checkpoint' }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'Initial message' });
        await waitFor(
            () => chatOf(target.id).orchestratorRunId && runOf(target.id).status === 'succeeded',
            'target ends'
        );
        const run = runOf(target.id);
        for (let i = 0; i < 52; i++) appendItem(h.store, run.id, { kind: 'user', text: `Earlier ${i} 🙂` });
        const anchor = appendItem(h.store, run.id, { kind: 'assistant', text: 'Anchor', done: true });
        const messages = listItems(h.store.db, run.id, 0).filter(item =>
            ['user', 'assistant', 'question'].includes(item.body.kind)
        );
        const digest = createHash('sha256');
        for (const item of [...messages].reverse())
            digest.update(`${JSON.stringify([item.id, item.seq, item.at, item.body])}\n`);
        const checkpoint = digest.digest('hex');
        h.ok('chat.setArchived', { chatId: target.id, archived: true });
        expect(
            (await json(`clowdy chat read ${target.id} --through ${anchor.id} --checkpoint ${checkpoint}`)).messages.at(
                -1
            ).text
        ).toBe('Anchor');
        const page = await json(
            `clowdy chat read ${target.id} --through ${anchor.id} --checkpoint ${checkpoint} --limit 1`
        );
        const earlier = await json(
            `clowdy chat read ${target.id} --through ${anchor.id} --checkpoint ${checkpoint} --limit 1 --before ${page.nextBefore}`
        );
        expect(earlier.messages[0].text).toBe('Earlier 51 🙂');
        const found = await json(
            `clowdy chat find ${target.id} --text Anchor --through ${anchor.id} --checkpoint ${checkpoint}`
        );
        expect(found.matches[0]).toMatchObject({ item: anchor.id, field: '/text' });
        const fieldArgs = `--item ${anchor.id} --field /text --through ${anchor.id} --checkpoint ${checkpoint}`;
        expect((await json(`clowdy chat field ${target.id} ${fieldArgs}`)).text).toBe('Anchor');
        expect((await shell(`clowdy chat read ${target.id} --checkpoint ${checkpoint}`)).code).toBe(1);
        expect((await shell(`clowdy chat read ${target.id} --through ${anchor.id} --checkpoint malformed`)).code).toBe(
            1
        );
        const original = messages[0]!;
        updateItem(h.store, run.id, original.seq, { kind: 'user', text: 'Changed in place' });
        expect(
            (await shell(`clowdy chat read ${target.id} --through ${anchor.id} --checkpoint ${checkpoint}`)).code
        ).toBe(1);
        expect(
            (
                await shell(
                    `clowdy chat find ${target.id} --text Anchor --through ${anchor.id} --checkpoint ${checkpoint}`
                )
            ).code
        ).toBe(1);
        expect((await shell(`clowdy chat field ${target.id} ${fieldArgs}`)).code).toBe(1);
    });

    test('finds and messages independent chats in its space', async () => {
        const { h, chat, chatOf, runOf, engine, on, shell, json } = await setup();
        const gate = latch();
        engine.steerAnswer = () => true;
        on('Hold receiver', held(gate));
        const target = h.ok('chat.create', { projectId: chat.projectId, title: 'Cache receiver' }).chat as Chat;
        const idle = h.ok('chat.create', { projectId: chat.projectId, title: 'Cache idle' }).chat as Chat;
        h.ok('chat.send', { chatId: target.id, text: 'Hold receiver' });
        h.ok('chat.send', { chatId: idle.id, text: 'Finish receiver' });
        await waitFor(
            () => runOf(target.id).status === 'running' && runOf(idle.id).status === 'succeeded',
            'receivers'
        );
        const first = await json('clowdy chat search --query Cache --limit 1');
        const second = await json(`clowdy chat search --query Cache --limit 1 --after ${first.nextAfter}`);
        expect([...first.chats, ...second.chats].map((item: { state: string }) => item.state).sort()).toEqual([
            'idle',
            'working',
        ]);
        expect(await json(`clowdy chat tell ${target.id} Please check`)).toEqual({ delivery: 'queued' });
        expect(chatOf(target.id).queue).toMatchObject([
            { text: 'Please check', mode: 'queue', from: { kind: 'chat', chatId: chat.id, title: chat.title } },
        ]);
        await Bun.sleep(100);
        expect(engine.steered).toEqual([]);
        gate.release();
        await waitFor(
            () =>
                engine.turns.some(
                    turn =>
                        turn.prompt.includes('[Message from chat') && messageOf(turn.prompt).endsWith('Please check')
                ),
            'queued message'
        );
        expect((await json(`clowdy chat read ${target.id}`)).messages).toContainEqual(
            expect.objectContaining({
                text: 'Please check',
                source: { kind: 'chat', chatId: chat.id, title: chat.title },
            })
        );
        const foreign = h.ok('chat.create', { projectId: h.openRepo('foreign').id, title: 'Cache foreign' })
            .chat as Chat;
        expect((await shell(`clowdy chat tell ${foreign.id} hello`)).code).toBe(1);
        expect((await shell(`clowdy chat tell ${chat.id} hello`)).code).toBe(1);
        h.ok('chat.setArchived', { chatId: idle.id, archived: true });
        expect((await shell(`clowdy chat tell ${idle.id} hello`)).code).toBe(1);
        expect(
            (await json('clowdy chat search --query Cache')).chats.map((item: { chatId: string }) => item.chatId)
        ).toEqual([target.id]);
    });

    test('finds a chat through its cached backend task link', async () => {
        const { h, backend, project, json } = await setup();
        const task = await backend.create('Linked task');
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            taskId: task.id,
            title: 'Linked chat',
        });
        expect((await json(`clowdy chat search --task ${task.key}`)).chats).toEqual([
            expect.objectContaining({ chatId: chat.id, state: 'new' }),
        ]);
    });

    test('messages an idle independent root chat in another worktree', async () => {
        const { h, project, chat, chatOf, runOf, engine, json } = await setup(true);
        const { chat: target } = (await h.okAsync('chat.create', {
            projectId: project.id,
            title: 'Other workspace',
            workspace: { mode: 'new' },
        })) as { chat: Chat };
        h.ok('chat.send', { chatId: target.id, text: 'Initial work' });
        await waitFor(() => runOf(target.id).status === 'succeeded', 'target worktree ready');
        expect(chat.workspace?.path).not.toBe(target.workspace?.path);
        expect(await json(`clowdy chat tell ${target.id} Continue work`)).toEqual({ delivery: 'started' });
        await waitFor(
            () => engine.turns.some(turn => messageOf(turn.prompt).endsWith('Continue work')),
            'continued turn'
        );
        expect(engine.turns.find(turn => messageOf(turn.prompt).endsWith('Continue work'))?.cwd).toBe(
            target.workspace?.path
        );
        expect((await json(`clowdy chat read ${target.id}`)).messages).toContainEqual(
            expect.objectContaining({
                text: 'Continue work',
                source: { kind: 'chat', chatId: chat.id, title: chat.title },
            })
        );
        expect(chatOf(target.id).parentChatId).toBeUndefined();
    });

    test('continues a title search past a bounded window with no matches', async () => {
        const { h, project, json } = await setup();
        for (let index = 0; index < 200; index++) h.ok('chat.create', { projectId: project.id, title: 'Unrelated' });
        const target = h.ok('chat.create', { projectId: project.id, title: 'Unique title' }).chat as Chat;
        const first = await json('clowdy chat search --query Unique');
        expect(first.chats).toEqual([]);
        const next = await json(`clowdy chat search --query Unique --after ${first.nextAfter}`);
        expect(next.chats).toEqual([expect.objectContaining({ chatId: target.id })]);
    });

    test('finds non-ASCII titles without case sensitivity', async () => {
        const { h, project, json } = await setup();
        const target = h.ok('chat.create', { projectId: project.id, title: 'Проверка КЭША' }).chat as Chat;
        expect((await json('clowdy chat search --query кэша')).chats).toEqual([
            expect.objectContaining({ chatId: target.id }),
        ]);
    });

    test('spawns a thread from a heredoc, then lists, tells, reads, waits for and stops it', async () => {
        const { h, store, chat, chatOf, runOf, on, shell, json } = await setup();
        const brief =
            'Look into the slow cache.\nIt\'s "slow"; $HOME and `date` stay as written.\nReport what you find';

        on('Report what you find', held(latch()));

        const spawned = await json(`clowdy thread spawn --title 'Cache check' --prompt-file - <<'EOF'\n${brief}\nEOF`);

        const thread = spawned.threadId as string;

        expect(thread).toMatch(/^cht_/);
        expect(spawned).toMatchObject({ title: 'Cache check', state: 'working' });

        expect(chatOf(thread)).toMatchObject({ parentChatId: chat.id, title: 'Cache check' });
        await waitFor(() => runOf(thread).status === 'running', 'the thread to run');
        // The brief arrives exactly as written, without the line break the heredoc ends with.
        expect(listItems(store.db, runOf(thread).id, 0)[0].body).toEqual({
            kind: 'user',
            text: brief,
            from: { kind: 'thread', chatId: chat.id, title: chat.title },
        });

        const listed = await json('clowdy thread list --json');

        expect(listed).toMatchObject({
            ok: true,
            result: { threads: [{ threadId: thread, title: 'Cache check', state: 'working' }] },
        });

        // The thread is busy and its agent takes no steer, so the message waits for its next turn.
        expect(await json(`clowdy thread tell ${thread} Also check the TTL, please`)).toEqual({ delivery: 'queued' });
        expect(chatOf(thread).queue?.map(item => item.text)).toEqual(['Also check the TTL, please']);

        expect(await json(`clowdy thread output ${thread}`)).toMatchObject({
            threadId: thread,
            state: 'working',
            text: 'working',
        });
        expect((await json(`clowdy thread log ${thread} --limit 5`)).lines.join('\n')).toContain('working');
        expect(await json(`clowdy thread wait ${thread} --timeout-seconds 1`)).toMatchObject({
            state: 'working',
            timedOut: true,
        });

        expect(await json(`clowdy thread stop ${thread}`)).toEqual({ stopped: true, state: 'stopped' });
        expect(runOf(thread).status).toBe('cancelled');
        expect(await json(`clowdy thread wait ${thread}`)).toMatchObject({ state: 'stopped', timedOut: false });
        expect(h.run(runOf(chat.id).id).status).toBe('running');
    });

    test('a wait blocks until the thread rests and answers with its report', async () => {
        const { runOf, on, shell, json } = await setup();
        const gate = latch();

        on('Count the tests', held(gate, 'There are 41 tests'));

        const { threadId } = await json('clowdy thread spawn --prompt "Count the tests"');

        await waitFor(() => runOf(threadId).status === 'running', 'the thread to run');

        const waiting = shell(`clowdy thread wait ${threadId} --timeout-seconds 30 --json`);

        await Bun.sleep(300);
        gate.release();

        const ran = await waiting;

        expect(ran.code).toBe(0);
        expect(JSON.parse(ran.stdout)).toMatchObject({
            ok: true,
            result: { threadId, state: 'idle', text: 'There are 41 tests', timedOut: false },
        });
    });

    test('--worktree has the daemon make a git worktree for the thread, which its agent works in, and is refused together with --cwd', async () => {
        const { h, engine, chat, chatOf, on, shell, json } = await setup();

        on('Rework the importer', held(latch()));

        const spawned = await json('clowdy thread spawn --worktree --prompt "Rework the importer"');
        const key = (spawned.threadId as string).slice(-8);
        const path = join(h.config.workspacesDir, 'repo', key, 'repo');

        expect(spawned.worktree).toEqual({ path, branch: `clowdy/${key}`, base: 'main' });
        expect(spawned).not.toHaveProperty('note');

        // Its first turn makes the worktree, and its agent starts in it.
        const turn = await waitFor(
            () => engine.turns.find(candidate => messageOf(candidate.prompt).endsWith('Rework the importer')),
            "the thread's agent to start"
        );

        expect(turn.cwd).toBe(path);
        expect(chatOf(spawned.threadId).workspace).toMatchObject({
            path,
            branch: `clowdy/${key}`,
            managed: true,
            ready: true,
        });
        expect(git(path, 'branch', '--show-current')).toBe(`clowdy/${key}`);

        // Without the option the thread is where its parent is.
        const plain = await json('clowdy thread spawn --no-worktree --prompt "Read the importer"');

        expect(plain).not.toHaveProperty('worktree');
        expect(chatOf(plain.threadId)).not.toHaveProperty('workspace');

        // Both ways of saying where the thread works are refused, and no thread is made.
        const refused = await shell(
            `clowdy thread spawn --worktree --cwd ${JSON.stringify(tempDir())} --prompt "Nope"`
        );

        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain('worktree and cwd both say where the thread works');
        expect(
            (await json('clowdy thread list')).threads.map((entry: { threadId: string }) => entry.threadId).sort()
        ).toEqual([spawned.threadId, plain.threadId].sort());
        expect(chatOf(chat.id).workspace).toBeUndefined();

        const help = await shell('clowdy thread spawn --help');

        expect(help.stdout).toMatch(/--worktree\s+Gives the thread a git worktree of its own/);
    });

    test('maintains individual task places through the agent shell', async () => {
        const { chat, json, shell } = await setup();
        const made = await json('clowdy task create Places');
        const first = await json(
            `clowdy task location-add ${made.task.key} --path /missing --pr-url https://example.com/pr/1`
        );
        const second = await json(`clowdy task location-add ${made.task.key} --path /other`);
        await json(`clowdy task location-update ${made.task.key} ${first.location.id} --path /new`);
        expect((await json(`clowdy task get ${made.task.key}`)).task.locations).toEqual([
            expect.objectContaining({
                id: first.location.id,
                taskId: made.task.id,
                chatId: chat.id,
                path: '/new',
                prUrl: 'https://example.com/pr/1',
            }),
            expect.objectContaining({ id: second.location.id, taskId: made.task.id, chatId: chat.id, path: '/other' }),
        ]);
        expect(
            (await shell(`clowdy task location-add ${made.task.key} --path /x --pr-url javascript:alert`)).code
        ).toBe(1);
        await json(`clowdy task location-remove ${made.task.key} ${first.location.id}`);
        expect((await json(`clowdy task get ${made.task.key}`)).task.locations).toHaveLength(1);
    });

    test('links an existing task through the agent shell', async () => {
        const { h, chat, backend, shell, json } = await setup();
        const task = await backend.create('Existing');
        const before = h.store.headCursor();

        expect((await json(`clowdy task link ${task.key}`)).task).toMatchObject({ key: task.key, status: 'To do' });
        expect((await shell(`clowdy task link ${task.key}`)).code).toBe(0);
        expect(h.events(before).map(event => event.data)).toEqual([
            { type: 'link.chatTask', link: { chatId: chat.id, taskId: task.id }, present: true },
        ]);
    });

    test('creates tasks from a heredoc, lists the work in flight, and changes a task with options', async () => {
        const { shell, json, full } = await setup();
        const description = 'Outcome: it exports.\nIt\'s "quoted"; $HOME and `date` stay as written.\nCheck: the page';

        const first = await json(`clowdy task create CSV export --description-file - <<'EOF'\n${description}\nEOF`);

        expect(first.task).toMatchObject({
            key: 'REP-1',
            title: 'CSV export',
            status: 'To do',
        });
        expect(first.task).not.toHaveProperty('description');
        expect((await json('clowdy task get REP-1')).task).toMatchObject({ description });
        expect((await full('clowdy task create "Document it" --depends-on REP-1 --status todo')).task).toMatchObject({
            key: 'REP-2',
            dependsOn: ['REP-1'],
        });

        const open = await json('clowdy task list');

        expect(open.tasks.map((row: { key: string }) => row.key).sort()).toEqual(['REP-1', 'REP-2']);
        expect((await json('clowdy task list --blocked')).tasks.map((row: { key: string }) => row.key)).toEqual([
            'REP-2',
        ]);
        expect(open).toMatchObject({ total: 2, counts: { todo: 2 } });
        expect(open.statuses[0]).toBe('Backlog (backlog)');
        expect(open.statuses).toContain('Done (done)');

        // Deferred work parked in Backlog stays out of work in flight, while its count and explicit filters include it.
        const deferred = await full('clowdy task create "Future cleanup" --status backlog');
        expect(deferred.task).toMatchObject({ key: 'REP-3', status: 'Backlog' });
        const withBacklog = await json('clowdy task list');
        expect(withBacklog.tasks.map((row: { key: string }) => row.key).sort()).toEqual(['REP-1', 'REP-2']);
        expect(withBacklog).toMatchObject({ total: 2, counts: { todo: 2, backlog: 1 } });
        expect((await json('clowdy task list --status backlog')).tasks.map((row: { key: string }) => row.key)).toEqual([
            'REP-3',
        ]);
        expect((await json('clowdy task list --all')).tasks.map((row: { key: string }) => row.key).sort()).toEqual([
            'REP-1',
            'REP-2',
            'REP-3',
        ]);

        expect((await full('clowdy task update REP-1 --status done')).task).toMatchObject({ status: 'Done' });
        expect((await json('clowdy task list')).tasks.map((row: { key: string }) => row.key)).toEqual(['REP-2']);
        expect((await json('clowdy task list --status done --json')).result).toMatchObject({
            total: 1,
            tasks: [{ key: 'REP-1' }],
        });
        expect((await json('clowdy task list --ready')).tasks.map((row: { key: string }) => row.key)).toEqual([
            'REP-2',
        ]);
        expect((await json('clowdy task list --query export')).tasks.map((row: { key: string }) => row.key)).toEqual([
            'REP-1',
        ]);
        expect((await json('clowdy task list --all --limit 1 --sort number')).nextCursor).toBeDefined();

        const replaced = await full(
            'clowdy task update REP-2 --description "Verification passed: 41 tests" --add-depends-on REP-1'
        );

        expect(replaced.task.description).toBe('Verification passed: 41 tests');
        expect((await json('clowdy task get REP-1')).task).toMatchObject({
            description,
            dependents: ['REP-2'],
        });

        // The removed statusId and append options are usage errors that list the options.
        const old = await shell('clowdy task update REP-2 --status-id done');

        expect(old.code).toBe(2);
        expect(old.stderr).toContain('Unknown option --status-id');
        expect(old.stderr).toContain('--status');

        const stale = await shell('clowdy task update REP-2 --append "a note"');

        expect(stale.code).toBe(2);
        expect(stale.stderr).toContain('Unknown option --append');
        expect(stale.stderr).toContain('--description');
        expect((await shell('clowdy task get REP-99')).code).toBe(1);
    });

    test('points a task at files and folders with --references, and changes the list with --add-references and --remove-references', async () => {
        const { shell, json, full } = await setup();

        const made = await full('clowdy task create "Sync the cache" --references .clowdy/work/cache/plan.md,src/');

        expect(made.task.references).toEqual(['default:.clowdy/work/cache/plan.md', 'default:src/']);
        expect(
            (await full('clowdy task update REP-1 --add-references notes.md --remove-references src/')).task.references
        ).toEqual(['default:.clowdy/work/cache/plan.md', 'default:notes.md']);
        expect((await json('clowdy task get REP-1')).task.references).toEqual([
            'default:.clowdy/work/cache/plan.md',
            'default:notes.md',
        ]);
        const combined = await shell('clowdy task update REP-1 --references plan.md --add-references b.md');

        expect(combined.code).toBe(1);
        expect(combined.stderr).toContain('do not combine it');
        expect((await shell('clowdy task update REP-1 --references ../outside.md')).code).toBe(1);
        expect((await shell('clowdy task create Plain')).code).toBe(0);
        expect((await json('clowdy task get REP-2')).task).not.toHaveProperty('references');
    });

    test('takes URLs in --references, and does not part a titled link at its commas', async () => {
        const { json, full } = await setup();
        const pr = 'https://github.com/acme/app/pull/12';
        const link = '[Notes [draft], part 1](https://example.com/a,b)';

        expect(
            (await full(`clowdy task create Ship --references 'app/[slug].md,${link},${pr}'`)).task.references
        ).toEqual(['default:app/[slug].md', link, pr]);
        expect(
            (
                await full(
                    `clowdy task update REP-1 '--remove-references=${link},app/[slug].md' --add-references '[Fix](${pr})'`
                )
            ).task.references
        ).toEqual([`[Fix](${pr})`]);
        expect((await json('clowdy task get REP-1')).task.references).toEqual([`[Fix](${pr})`]);

        // Brackets in the URL belong to it, before and around a comma, and the link ends at its own.
        const bracketed = ['[x](https://e.com/a_(b),c)', '[y](https://e.com/a_(b,(c,d)),e)', 'z.md'];

        expect((await full(`clowdy task update REP-1 --references '${bracketed.join(',')}'`)).task.references).toEqual([
            '[x](https://e.com/a_(b),c)',
            '[y](https://e.com/a_(b,(c,d)),e)',
            'default:z.md',
        ]);
    });

    test('puts labels on a task, changes them by name and filters the canonical board', async () => {
        const { backend, shell, json, full } = await setup();
        const keys = (answer: { tasks: { key: string }[] }) => answer.tasks.map(row => row.key);
        const first = await full('clowdy task create "Pick a vendor" --labels blocked,"Needs design"');
        expect(first.task.labels).toEqual(['blocked', 'Needs design']);
        expect((await backend.board()).labels.map(label => label.name)).toEqual(['blocked', 'Needs design']);
        await full('clowdy task create "Plain task"');
        expect((await json('clowdy task get REP-1')).task.labels).toEqual(['blocked', 'Needs design']);
        expect((await json('clowdy task get REP-2')).task).not.toHaveProperty('labels');
        expect(keys(await json('clowdy task list --label blocked'))).toEqual(['REP-1']);
        expect(keys(await json('clowdy task list --label BLOCKED,"needs design" --sort number'))).toEqual(['REP-1']);
        expect(keys(await json('clowdy task list --label unknown'))).toEqual([]);
        const updated = await full('clowdy task update REP-2 --add-labels blocked,design-system');
        expect(updated.task.labels).toEqual(['blocked', 'design-system']);
        expect(
            (await full('clowdy task update REP-1 --remove-labels BLOCKED,not-a-label,design-system')).task.labels
        ).toEqual(['Needs design']);
        expect(keys(await json('clowdy task list --label blocked'))).toEqual(['REP-2']);
        expect((await full('clowdy task update REP-2 --remove-labels blocked,design-system')).task).not.toHaveProperty(
            'labels'
        );
        await full('clowdy task update REP-1 --add-labels blocked --status done');
        expect(keys(await json('clowdy task list --label blocked'))).toEqual([]);
        expect(keys(await json('clowdy task list --label blocked --all'))).toEqual(['REP-1']);
        const help = await shell('clowdy task update --help');
        expect(help.stdout).toContain('--add-labels');
        expect(help.stdout).toContain('--remove-labels');
        expect((await shell('clowdy task list --help')).stdout).toContain('--label');
    });

    test('puts a task inside another with --parent, lists a part of the tree, and takes a task out again with --clear-parent', async () => {
        const { shell, json, full } = await setup();
        const keys = (answer: { tasks: { key: string }[] }) => answer.tasks.map(row => row.key);

        await full("clowdy task create Epic --description-file - <<'EOF'\n- [x] design\n- [ ] build\nEOF");

        expect((await full('clowdy task create "Stage one" --parent REP-1')).task).toMatchObject({
            key: 'REP-2',
            parent: 'REP-1',
        });
        await full('clowdy task create "Stage two" --parent REP-1 --status done');
        await full('clowdy task create Step --parent REP-2');
        await full('clowdy task create "Another root"');

        expect(keys(await json('clowdy task list --parent REP-1 --sort number'))).toEqual(['REP-2']);
        expect(keys(await json('clowdy task list --parent REP-1 --all --sort number'))).toEqual(['REP-2', 'REP-3']);
        expect(keys(await json('clowdy task list --under REP-1 --sort number'))).toEqual(['REP-2', 'REP-4']);
        expect(keys(await json('clowdy task list --roots --sort number'))).toEqual(['REP-1', 'REP-5']);
        expect(await json('clowdy task list --under REP-1 --all')).toMatchObject({
            total: 3,
            counts: { todo: 2, done: 1 },
        });
        expect((await json('clowdy task get REP-1')).task.children).toEqual(['REP-2', 'REP-3']);

        expect((await full('clowdy task update REP-4 --parent REP-1')).task).toMatchObject({
            parent: 'REP-1',
        });
        expect((await full('clowdy task update REP-4 --no-clear-parent --title Stepper')).task).toMatchObject({
            title: 'Stepper',
            parent: 'REP-1',
        });
        expect((await full('clowdy task update REP-4 --clear-parent')).task).not.toHaveProperty('parent');
        expect(keys(await json('clowdy task list --roots --sort number'))).toEqual(['REP-1', 'REP-4', 'REP-5']);

        const both = await shell('clowdy task update REP-4 --parent REP-1 --clear-parent');

        expect(both.code).toBe(1);
        expect(both.stderr).toContain('Give parent or clearParent');

        const loop = await shell('clowdy task update REP-1 --parent REP-2');

        expect(loop.code).toBe(1);
        expect(loop.stderr).toContain('cannot be inside itself');
        expect((await shell('clowdy task create Orphan --parent REP-99')).code).toBe(1);

        // The detach flag is a plain boolean, and --no-parent is not a way to spell it: the parser says what exists.
        const wrong = await shell('clowdy task update REP-4 --no-parent');

        expect(wrong.code).toBe(2);
        expect(wrong.stderr).toContain('Unknown option --no-parent');
        expect(wrong.stderr).toContain('--clear-parent');

        const help = await shell('clowdy task update --help');

        expect(help.stdout).toContain('--clear-parent');
        expect(help.stdout).toContain('--clear-parent');
        expect(help.stdout).toContain('--parent <text>');
        expect(help.stdout).toContain('clowdy task update CLW-7 --clear-parent');
        expect((await shell('clowdy task list --help')).stdout).toMatch(/--under <text>/);
    });

    test('archives closed subtrees from bare words, pages the archive and restores task batches', async () => {
        const { shell, json, backend } = await setup();
        const keys = (answer: { tasks: { key: string }[] }) => answer.tasks.map(row => row.key);
        await json('clowdy task create Epic --status done');
        await json('clowdy task create "Stage one" --parent REP-1 --status done');
        await json('clowdy task create "Stage two" --parent REP-1 --status canceled');
        await json('clowdy task create Loose --status done');
        await json('clowdy task create Open');
        await json('clowdy task create "In the epic" --parent REP-1');
        const refused = await shell('clowdy task archive REP-1');
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain('REP-6 not closed');
        expect(keys(await json('clowdy task list --archived'))).toEqual([]);
        await json('clowdy task update REP-6 --status done');
        expect(await json('clowdy task archive REP-1 REP-4')).toEqual({
            archived: ['REP-1', 'REP-2', 'REP-3', 'REP-6', 'REP-4'],
        });
        expect(keys(await json('clowdy task list --all --sort number'))).toEqual(['REP-5']);
        const first = await json('clowdy task list --archived --limit 2');
        expect(first.tasks).toHaveLength(2);
        expect(first.nextCursor).toBeTruthy();
        const next = await json(`clowdy task list --archived --limit 100 --after '${first.nextCursor}'`);
        expect([...keys(first), ...keys(next)].sort()).toEqual(['REP-1', 'REP-2', 'REP-3', 'REP-4', 'REP-6']);
        expect((await backend.detail('REP-1')).task.archivedAt).toBeNumber();
        expect((await json('clowdy task get REP-1')).task).toMatchObject({
            key: 'REP-1',
            children: expect.arrayContaining([
                expect.stringMatching(/^tsk_/),
                expect.stringMatching(/^tsk_/),
                expect.stringMatching(/^tsk_/),
            ]),
        });
        expect((await shell('clowdy task unarchive REP-2')).code).toBe(1);
        expect(await json('clowdy task unarchive REP-1')).toEqual({ restored: ['REP-1', 'REP-2', 'REP-3', 'REP-6'] });
        expect(keys(await json('clowdy task list --archived'))).toEqual(['REP-4']);
        await json('clowdy task update REP-6 --status todo');
        expect(await json('clowdy task archive REP-1 --cancel REP-5')).toEqual({
            archived: ['REP-1', 'REP-2', 'REP-3', 'REP-6', 'REP-5'],
            canceled: ['REP-6', 'REP-5'],
        });
        expect(await json('clowdy task unarchive REP-1 REP-5')).toEqual({
            restored: ['REP-1', 'REP-2', 'REP-3', 'REP-6', 'REP-5'],
        });
    });

    test('says how to give the tasks in the help, and refuses no task, an option it does not have, a task that is not there and open work', async () => {
        const { shell, json } = await setup();
        const help = await shell('clowdy task archive --help');

        expect(help.code).toBe(0);
        expect(help.stdout).toContain('Usage: clowdy task archive <task-id>... [options]');
        expect(help.stdout).toMatch(/<task-id>\.\.\. +The tasks to archive, each by key/);
        expect(help.stdout).toContain('--cancel');
        expect(help.stdout).toContain('clowdy task archive CLW-3 --cancel');
        expect(help.stdout).toContain('is refused without --cancel');
        expect((await shell('clowdy task unarchive --help')).stdout).toContain(
            'Usage: clowdy task unarchive <task-id>... [options]'
        );
        expect((await shell('clowdy task list --help')).stdout).toMatch(/--archived\s+List the archive instead/);
        expect((await shell('clowdy task list --help')).stdout).toContain('clowdy task list --archived');
        expect((await shell('clowdy task --help')).stdout).toMatch(/task archive +Archives closed tasks/);
        expect((await shell('clowdy task --help')).stdout).toMatch(/task unarchive +Brings archived tasks back/);

        const none = await shell('clowdy task archive');

        expect(none.code).toBe(2);
        expect(none.stderr).toContain('Missing <task-id>');
        expect((await shell('clowdy task archive --force REP-1')).stderr).toContain('Unknown option --force');
        expect((await shell('clowdy task archive REP-99')).code).toBe(1);

        await json('clowdy task create Busy');
        expect((await shell('clowdy task archive REP-1')).stderr).toContain('not closed');
        expect((await shell('clowdy task archive REP-1 --no-cancel')).code).toBe(1);
    });

    test('adds and removes chat outputs by a path relative to the shell', async () => {
        const { json, shell } = await setup();
        const outputs = async () =>
            (await json('clowdy chat output-list')).outputs.map(({ output }: { output: string }) => output);

        expect((await shell('mkdir -p apps/web && cd apps/web && clowdy chat output-add docs/plan.md')).code).toBe(0);
        expect((await shell("clowdy chat output-add '[Report](https://example.com/a)'")).code).toBe(0);
        expect((await shell('clowdy chat output-add /etc/hosts')).code).toBe(1);
        expect(await outputs()).toEqual(['apps/web/docs/plan.md', '[Report](https://example.com/a)']);

        expect((await shell('cd apps && clowdy chat output-remove web/docs/plan.md')).code).toBe(0);
        const [{ id }] = (await json('clowdy chat output-list')).outputs;
        expect((await shell(`clowdy chat output-remove ${id}`)).code).toBe(0);
        expect(await outputs()).toEqual([]);
    });

    test('attaches files by a path relative to the shell, lists them in task get and detaches one by name', async () => {
        const { json, shell } = await setup();

        await json('clowdy task create Crash');

        const attached = await shell(
            "printf 'png' > shot.png && printf 'log' > log.txt && clowdy task attach REP-1 shot.png ./log.txt"
        );

        expect(attached.code).toBe(0);
        expect(attached.stdout).toMatch(
            /^Attached shot\.png \(image\/png, 3 B\) as att_[\w-]+\nAttached log\.txt \(text\/plain[^)]*, 3 B\) as att_[\w-]+/
        );

        const listed = (await json('clowdy task get REP-1')).task.attachments as { name: string; path: string }[];

        expect(listed.map(file => file.name)).toEqual(['shot.png', 'log.txt']);
        expect(listed[0]).not.toHaveProperty('path');
        expect((await shell('clowdy task detach REP-1 shot.png')).code).toBe(0);
        expect((await json('clowdy task attach REP-1 log.txt --json')).result.attachments).toEqual([
            expect.objectContaining({ name: 'log.txt', size: 3 }),
        ]);
        expect((await shell('clowdy task attach REP-1 missing.png')).stderr).toContain('does not exist');
    });

    test('leaves a comment from words, --body, a heredoc or a pipe, reads them back page by page, and shows the latest in task get', async () => {
        const { backend, json, full } = await setup();
        const note = 'Found the cause.\nIt\'s "the cache"; $HOME and `date` stay as written.\n\n- [x] checked';

        await full('clowdy task create Epic');

        const words = await json('clowdy task comment REP-1 The cache key ignores the locale');

        expect(words).toEqual({ comment: { id: expect.any(String) } });
        expect((await full('clowdy task comment REP-1 --body "Via the option"')).comment.body).toBe('Via the option');

        // A heredoc as --body-file -, and as a bare - in the body's place (the convention thread tell has): the text arrives as written, without the line break the heredoc ends with.
        expect((await full(`clowdy task comment REP-1 --body-file - <<'EOF'\n${note}\nEOF`)).comment.body).toBe(note);
        expect((await full(`clowdy task comment REP-1 - <<'EOF'\n${note}\nEOF`)).comment.body).toBe(note);
        expect((await full("printf 'From a pipe\\n' | clowdy task comment REP-1 -")).comment.body).toBe('From a pipe');

        const stored = (await backend.detail((await json('clowdy task get REP-1')).task.id)).comments;

        expect(stored).toHaveLength(5);
        expect(stored.every(comment => comment.author.kind === 'agent')).toBe(true);
        expect(stored.map(comment => comment.body)).toEqual([
            'The cache key ignores the locale',
            'Via the option',
            note,
            note,
            'From a pipe',
        ]);

        const got = (await json('clowdy task get REP-1')).task;

        expect(got.comments).toHaveLength(5);

        const first = await json('clowdy task comments REP-1 --limit 2');

        expect(first).toMatchObject({
            total: 5,
            shown: 2,
            comments: [{ body: 'The cache key ignores the locale' }, { body: 'Via the option' }],
        });
        expect(first.nextCursor).toBeDefined();

        const next = await json(`clowdy task comments REP-1 --limit 2 --cursor '${first.nextCursor}'`);

        expect(next.comments.map((comment: { body: string }) => comment.body)).toEqual([note, note]);
        expect(
            (await json(`clowdy task comments REP-1 --cursor '${next.nextCursor}'`)).comments.map(
                (comment: { body: string }) => comment.body
            )
        ).toEqual(['From a pipe']);
        expect((await json('clowdy task comments REP-1 --json')).result).toMatchObject({ total: 5, shown: 5 });
        expect((await full('clowdy task create Quiet')).task).not.toHaveProperty('comments');
        expect(await json('clowdy task comments REP-2')).toEqual({ comments: [], total: 0, shown: 0 });
    });

    test('refuses an empty comment, one for a task that does not exist, and a body given twice, and says how to give one in the help', async () => {
        const { shell, json } = await setup();

        await json('clowdy task create Epic');

        const empty = await shell('clowdy task comment REP-1 --body ""');

        expect(empty.code).toBe(1);
        expect(empty.stderr).toContain('The comment is empty');

        const blank = await shell('clowdy task comment REP-1 --body-file -', { stdin: '  \n' });

        expect(blank.code).toBe(2);
        expect(blank.stderr).toContain('stdin was empty');
        expect((await shell('clowdy task comment REP-1 -', { stdin: 'ignore' })).code).toBe(2);
        expect((await shell('clowdy task comment REP-99 Hello')).code).toBe(1);

        const twice = await shell('clowdy task comment REP-1 Hello --body World');

        expect(twice.code).toBe(2);
        expect(twice.stderr).toContain('body is given twice');

        const missing = await shell('clowdy task comment REP-1');

        expect(missing.code).toBe(2);
        expect(missing.stderr).toContain('Missing <body>');
        expect((await shell('clowdy task comments REP-1 --limit 101')).code).toBe(1);
        expect((await shell('clowdy task comment REP-1 Hello --parent REP-2')).stderr).toContain(
            'Unknown option --parent'
        );

        const help = (await shell('clowdy task comment --help')).stdout;

        expect(help).toContain('Usage: clowdy task comment <task-id> <body> [options]');
        expect(help).toMatch(/<body>/);
        expect(help).toContain("clowdy task comment CLW-3 --body-file - <<'EOF'");
        expect((await shell('clowdy task comments --help')).stdout).toContain(
            'clowdy task comments CLW-3 --cursor <nextCursor>'
        );
        expect((await shell('clowdy task --help')).stdout).toMatch(/task comment\s+Adds a Markdown comment to a task/);
        expect((await shell('clowdy task --help')).stdout).toMatch(/task comments\s+Reads comments of a task/);
    });

    test("a refused call exits 1 with the daemon's message, a bad command line 2, and stdin with nothing in it 2 without hanging", async () => {
        const { chat, shell } = await setup();

        const refused = await shell(`clowdy thread stop ${chat.id}`);

        expect(refused.code).toBe(1);
        expect(refused.stdout).toBe('');
        expect(refused.stderr).toContain('is not below you');

        const missing = await shell('clowdy thread spawn --title "No brief"');

        expect(missing.code).toBe(2);
        expect(missing.stderr).toContain('Missing --prompt');

        const unknown = await shell('clowdy thread fork cht_1');

        expect(unknown.code).toBe(2);
        expect(unknown.stderr).toContain('Unknown command "thread fork"');

        const empty = await shell('clowdy thread spawn --prompt-file -', { stdin: 'ignore' });

        expect(empty.code).toBe(2);
        expect(empty.stderr).toContain('stdin was empty');

        const silent = await shell('clowdy thread spawn --prompt-file -', {
            stdin: 'open',
            env: { CLOWDY_CLI_STDIN_IDLE_MS: '300' },
        });

        expect(silent.code).toBe(2);
        expect(silent.stderr).toContain('Nothing came on stdin');
    });

    test('a wrong credential and a session that ended exit 4', async () => {
        const { access, shell } = await setup();

        const wrong = await shell('clowdy thread list', { env: { CLOWDY_CLI_AUTH: 'not-the-credential' } });

        expect(wrong.code).toBe(4);
        expect(wrong.stderr).toContain('no longer valid');

        const outside = await shell('clowdy thread list', {
            env: { CLOWDY_CLI_URL: undefined, CLOWDY_CLI_AUTH: undefined },
        });

        expect(outside.code).toBe(4);
        expect(outside.stderr).toContain('inside an agent session');

        access.dispose();

        const ended = await shell('clowdy thread list --json');

        expect(ended.code).toBe(4);
        expect(JSON.parse(ended.stdout)).toMatchObject({ ok: false, error: { code: 'unreachable' } });
    });

    test("the help's examples use only commands and options the task, thread, workflow, memory and worktree tools have", async () => {
        const { h, store, chat, tools } = await setup();
        const { runs, threads } = h.daemon.services;
        // The memory tools are there only when a scope is reachable: a personal home that is a membership of this daemon is one.
        workerStoreFor(h.config.dataDir).saveMembership({
            backendId: 'home',
            url: 'http://127.0.0.1:9',
            machineId: 'm',
            token: 't',
            ca: null,
        });
        writeMemorySettings(store.db, { personalBackendId: 'home' });
        // `worktree_name` is there only for a chat whose worktree is its own and has no name yet; its definition is the same whichever chat asks.
        const all = [
            ...tools,
            ...memoryTools(toolDeps(h.daemon.services), h.run(chat.orchestratorRunId as string), 'write'),
            worktreeNameTool(toolDeps(h.daemon.services), h.run(chat.orchestratorRunId as string), chat.id),
            ...automationStepToolDefinitions(toolDeps(h.daemon.services), h.run(chat.orchestratorRunId as string)),
            // There only for the chats of a run.
            automationReplyTool({} as never, 'atr_1'),
            planUpdateTool(toolDeps(h.daemon.services), h.run(chat.orchestratorRunId as string)),
            // There only for an agent without an image tool of its own.
            ...imageTools(
                {
                    ...toolDeps(h.daemon.services),
                    images: {
                        generation: { enabled: true, generate: () => Promise.reject(new Error('not run')) },
                        attachments: h.daemon.services.attachments,
                    },
                },
                h.run(chat.orchestratorRunId as string)
            ),
        ];
        const commands = new Map(
            all.filter(candidate => candidate.cli).map(candidate => [candidate.name, candidate as unknown as CliTool])
        );

        expect([...commands.keys()].sort()).toEqual([
            'automation_again',
            'automation_cancel',
            'automation_check',
            'automation_delete',
            'automation_devices',
            'automation_done',
            'automation_get',
            'automation_history',
            'automation_list',
            'automation_log',
            'automation_new',
            'automation_off',
            'automation_on',
            'automation_reply',
            'automation_retry',
            'automation_run',
            'automation_run_get',
            'automation_runs',
            'automation_save',
            'automation_stop',
            'board_list',
            'board_post',
            'chat_ci_follow',
            'chat_ci_unfollow',
            'chat_field',
            'chat_find',
            'chat_output_add',
            'chat_output_list',
            'chat_output_remove',
            'chat_pr_link',
            'chat_pr_unlink',
            'chat_read',
            'chat_search',
            'chat_share_image',
            'chat_tell',
            'computer_cleanup',
            'git_carry',
            'git_post_commit',
            'git_pr_attribution',
            'git_pr_comment',
            'git_pr_create',
            'git_pr_list',
            'git_pr_merge',
            'git_workflow_run',
            'image_generate',
            'lock_acquire',
            'lock_release',
            'memory_delete',
            'memory_list',
            'memory_read',
            'memory_write',
            'plan_update',
            'task_archive',
            'task_assignees',
            'task_attach',
            'task_claim',
            'task_comment',
            'task_comments',
            'task_create',
            'task_detach',
            'task_get',
            'task_link',
            'task_list',
            'task_location_add',
            'task_location_remove',
            'task_location_update',
            'task_release',
            'task_unarchive',
            'task_update',
            'thread_archive',
            'thread_list',
            'thread_log',
            'thread_output',
            'thread_spawn',
            'thread_stop',
            'thread_tell',
            'thread_wait',
            'workflow_history',
            'workflow_list',
            'workflow_run',
            'workflow_status',
            'workflow_stop',
            'workflow_validate',
            'worktree_move',
            'worktree_name',
        ]);

        for (const [name, lines] of Object.entries(EXAMPLES)) {
            const known = commands.get(name);

            expect({ name, known: Boolean(known) }).toEqual({ name, known: true });

            for (const line of lines.filter(candidate => candidate.startsWith('clowdy '))) {
                expect(line.startsWith(`clowdy ${name.replace('_', ' ').replaceAll('_', '-')} `)).toBe(true);

                const flags = [...line.split('#')[0].matchAll(/(?:^|\s)--([a-z][a-z-]*)/g)].map(match => match[1]);

                expect({
                    line,
                    unknown: flags.filter(flag => !['json', 'help', ...flagsOf(known as CliTool)].includes(flag)),
                }).toEqual({ line, unknown: [] });
            }
        }
    });

    test('clowdy plan update accepts inline JSON and markdown or JSON via --steps-file -', async () => {
        const { h, parent } = await setup();
        const shim = installShim(tempDir());
        const bridge = new ToolBridge();
        bridges.push(bridge);
        const access = bridge.register(
            toolsFor(toolDeps(h.daemon.services), parent, h.daemon.services.runs.modeOf(parent), 'cli', 'cli'),
            new AbortController().signal
        );
        const env = {
            PATH: `${shim.dir}${delimiter}${process.env.PATH}`,
            CLOWDY_CLI: shim.command,
            CLOWDY_CLI_URL: access.cli?.url,
            CLOWDY_CLI_AUTH: access.cli?.auth,
        };

        const inline = await run(
            [
                shim.command,
                'plan',
                'update',
                '--explanation',
                'Inline JSON plan',
                '--steps',
                '[{"title":"Read","status":"completed"},{"title":"Write","activeTitle":"Writing","status":"in_progress"}]',
            ],
            { env }
        );
        expect(inline.code).toBe(0);
        expect(h.run(parent.id).workPlan).toEqual({
            explanation: 'Inline JSON plan',
            steps: [
                { title: 'Read', status: 'completed' },
                { title: 'Write', activeTitle: 'Writing', status: 'in_progress' },
            ],
        });

        const markdown = await run([shim.command, 'plan', 'update', '--steps-file', '-'], {
            env,
            stdin: '- [x] Read code\n- [~] Edit files\n- [-] Skip old\n- [ ] Run checks\n',
        });
        expect(markdown.code).toBe(0);
        expect(h.run(parent.id).workPlan).toEqual({
            steps: [
                { title: 'Read code', status: 'completed' },
                { title: 'Edit files', status: 'in_progress' },
                { title: 'Skip old', status: 'cancelled' },
                { title: 'Run checks', status: 'pending' },
            ],
        });

        const bareBox = await run([shim.command, 'plan', 'update', '--steps-file', '-'], {
            env,
            stdin: '[x] Read code\n[ ] Run checks\n',
        });
        expect(bareBox.code).toBe(0);
        expect(h.run(parent.id).workPlan).toEqual({
            steps: [
                { title: 'Read code', status: 'completed' },
                { title: 'Run checks', status: 'pending' },
            ],
        });
    });

    test('git wrapper triggers post-commit sync in project repo when enabled and skips when disabled, merge-checkout, or outside project', async () => {
        const { h, parent } = await setup();
        const bare = tempDir();
        const repoDir = h.daemon.services.runs.projectOf(parent).folders[0]!.path;
        git(bare, 'init', '--bare');
        git(repoDir, 'remote', 'add', 'origin', bare);
        git(repoDir, 'push', '-u', 'origin', 'HEAD');

        const shim = installShim(tempDir());
        const bridge = new ToolBridge();
        bridges.push(bridge);
        const access = bridge.register(
            toolsFor(toolDeps(h.daemon.services), parent, h.daemon.services.runs.modeOf(parent)),
            new AbortController().signal
        );
        const env = {
            PATH: `${shim.dir}${delimiter}${process.env.PATH}`,
            CLOWDY_CLI: shim.command,
            CLOWDY_CLI_URL: access.cli?.url,
            CLOWDY_CLI_AUTH: access.cli?.auth,
        };

        const shimGit = join(shim.dir, 'git');
        git(repoDir, 'config', 'user.email', 'test@clowdy.app');
        git(repoDir, 'config', 'user.name', 'Test');
        git(repoDir, 'config', 'commit.gpgsign', 'false');

        // Outside-project /tmp repo commit should succeed quietly without pushing to project's origin.
        const outside = tempDir();
        const outsideBare = tempDir();
        git(outsideBare, 'init', '--bare');
        git(outside, 'init');
        git(outside, 'config', 'user.email', 'test@clowdy.app');
        git(outside, 'config', 'user.name', 'Test');
        git(outside, 'config', 'commit.gpgsign', 'false');
        git(outside, 'remote', 'add', 'origin', outsideBare);
        writeFileSync(join(outside, 'a.txt'), 'hi\n');
        git(outside, 'add', 'a.txt');
        const outsideCommit = await run([shimGit, 'commit', '-m', 'outside commit'], { cwd: outside, env });
        expect(outsideCommit.code).toBe(0);
        expect(outsideCommit.stdout).not.toContain('[clowdy] Synced');
        expect(() => git(outsideBare, 'rev-parse', '--verify', 'HEAD')).toThrow();

        const branch = git(repoDir, 'branch', '--show-current');
        // Commit inside project repo with auto-sync enabled pushes immediately.
        writeFileSync(join(repoDir, 'synced.txt'), 'one\n');
        git(repoDir, 'add', 'synced.txt');
        const syncedCommit = await run([shimGit, 'commit', '-m', 'synced commit'], { cwd: repoDir, env });
        expect(syncedCommit.code).toBe(0);
        expect(syncedCommit.stdout).toContain('[clowdy] Synced');
        const localHead = git(repoDir, 'rev-parse', 'HEAD');
        expect(git(bare, 'rev-parse', branch)).toBe(localHead);

        // Disable gitAutoSync: commit stays local.
        writeGitAutoSync(h.daemon.services.store.db, false);
        writeFileSync(join(repoDir, 'local.txt'), 'two\n');
        git(repoDir, 'add', 'local.txt');
        const localCommit = await run([shimGit, 'commit', '-m', 'local commit'], { cwd: repoDir, env });
        expect(localCommit.code).toBe(0);
        expect(localCommit.stdout).not.toContain('[clowdy] Synced');
        expect(git(bare, 'rev-parse', branch)).toBe(localHead);

        // Re-enable gitAutoSync, but set delivery to merge-checkout: commit stays local.
        writeGitAutoSync(h.daemon.services.store.db, true);
        const { level } = h.daemon.services.runs.policyOf(parent);
        const profile = preferencesFromAutopilotPolicy(defaultAutopilotPolicy(level));
        h.ok('settings.setAutopilotProfiles', {
            profiles: { [level]: { ...profile, delivery: { ...profile.delivery, mode: 'merge-checkout' } } },
        });
        writeFileSync(join(repoDir, 'merge.txt'), 'three\n');
        git(repoDir, 'add', 'merge.txt');
        const mergeModeCommit = await run([shimGit, 'commit', '-m', 'merge mode commit'], { cwd: repoDir, env });
        expect(mergeModeCommit.code).toBe(0);
        expect(mergeModeCommit.stdout).not.toContain('[clowdy] Synced');
        expect(git(bare, 'rev-parse', branch)).toBe(localHead);
    });

    test("the git wrapper passes over another daemon's wrapper on the PATH instead of calling it back", async () => {
        const first = installShim(tempDir());
        const second = installShim(tempDir());
        const ran = await run([join(first.dir, 'git'), '--version'], {
            env: { PATH: `${first.dir}${delimiter}${second.dir}${delimiter}${process.env.PATH}` },
        });

        expect(ran.code).toBe(0);
        expect(ran.stdout).toStartWith('git version');
    });

    test('the git wrapper runs the git after its own folder on the PATH, not a script before it that calls the wrapper back', async () => {
        const shim = installShim(tempDir());
        const before = tempDir();
        const entered = join(before, 'entered');

        // A script that records git and calls the wrapper by its path, as a test's or a tool's would: run twice, the wrapper took it for git.
        writeFileSync(
            join(before, 'git'),
            [
                '#!/bin/sh',
                `[ -e '${entered}' ] && exit 99`,
                `touch '${entered}'`,
                `exec '${join(shim.dir, 'git')}' "$@"`,
            ].join('\n')
        );
        chmodSync(join(before, 'git'), 0o755);

        const ran = await run([join(before, 'git'), '--version'], {
            env: { PATH: `${before}${delimiter}${shim.dir}${delimiter}${process.env.PATH}` },
        });

        expect(ran.code).toBe(0);
        expect(ran.stdout).toStartWith('git version');
    });

    test('the git wrapper still finds a git before its own folder when none comes after', async () => {
        const shim = installShim(tempDir());
        const real = tempDir();
        const tools = tempDir();

        // Only the real git before the wrapper, and after it only what the wrapper's script needs.
        symlinkSync(REAL_GIT, join(real, 'git'));
        for (const tool of ['dirname', 'sed', 'grep']) symlinkSync(Bun.which(tool) as string, join(tools, tool));

        const ran = await run([join(shim.dir, 'git'), '--version'], {
            env: { PATH: `${real}${delimiter}${shim.dir}${delimiter}${tools}` },
        });

        expect(ran.code).toBe(0);
        expect(ran.stdout).toStartWith('git version');
    });

    test('parseGitCommitInvocation handles -C, --work-tree, --git-dir, dry-run flags, and non-commit subcommands', () => {
        expect(parseGitCommitInvocation(['log', '--grep=commit'], '/repo')).toEqual({
            isCommit: false,
            skip: false,
            cwd: '/repo',
        });
        expect(parseGitCommitInvocation(['-C', 'apps/cli', 'commit', '-m', 'fix a & b'], '/repo')).toEqual({
            isCommit: true,
            skip: false,
            cwd: '/repo/apps/cli',
        });
        expect(parseGitCommitInvocation(['--work-tree=/tmp/wt', 'commit', '-m', 'ok'], '/repo')).toEqual({
            isCommit: true,
            skip: false,
            cwd: '/tmp/wt',
        });
        expect(parseGitCommitInvocation(['--git-dir=/tmp/other/.git', 'commit', '-m', 'ok'], '/repo')).toEqual({
            isCommit: true,
            skip: true,
            cwd: '/repo',
        });
        expect(parseGitCommitInvocation(['commit', '--short'], '/repo')).toEqual({
            isCommit: true,
            skip: true,
            cwd: '/repo',
        });
        expect(parseGitCommitInvocation(['commit', '--porcelain'], '/repo')).toEqual({
            isCommit: true,
            skip: true,
            cwd: '/repo',
        });
    });
});

describe('the agent process of a session with shell commands', () => {
    let shim: Shim;

    /** What the fake agent said for each line of its prompt, one message per directive. */
    async function session(
        prompt: string,
        tools: ToolDefinition[],
        options: Parameters<typeof rig>[0] = {},
        registered: ReturnType<ToolBridge['register']>[] = []
    ) {
        shim ??= installShim(tempDir());

        const r = rig({
            shim,
            env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                CLOWDY_CLI_URL: 'http://stale.example',
                CLOWDY_CLI_AUTH: 'stale',
            },
            ...options,
        });
        const register = r.bridge.register.bind(r.bridge);

        r.bridge.register = (...args) => {
            const access = register(...args);

            registered.push(access);

            return access;
        };

        const { session: started } = r.start(prompt, { tools });
        const events = await collect(started);

        await started.close();
        bridges.push(r.bridge);

        return { events, registered };
    }

    const listing = command('thread_list', async () => ({ threads: ['cht_1'] }));
    const plain = tool('task_list', async () => 'tasks');

    test('has the command first on its PATH, the credential that works while the session lives, and no CLI tool among its MCP tools', async () => {
        const { events, registered } = await session(
            [
                'env CLOWDY_CLI_URL',
                'env CLOWDY_CLI_AUTH',
                'env CLOWDY_CLI',
                'env PATH',
                'shell clowdy thread list',
                'shell PATH=/usr/bin:/bin; "$CLOWDY_CLI" thread list --json',
                'tools',
            ].join('\n'),
            [plain, listing]
        );
        const text = textOf(events);
        const [access] = registered;

        expect(registered).toHaveLength(1);
        expect(text).toContain(`CLOWDY_CLI_URL=${access.cli?.url}`);
        expect(text).toContain(`CLOWDY_CLI_AUTH=${access.cli?.auth}`);
        expect(text).toContain(`CLOWDY_CLI=${shim.command}`);
        expect(text).toContain(`PATH=${shim.dir}${delimiter}`);
        expect(text).toContain(JSON.stringify({ code: 0, stdout: '{"threads":["cht_1"]}\n', stderr: '' }));
        // A shell whose PATH lost the command still has it by its absolute path.
        expect(text).toContain(
            JSON.stringify({ code: 0, stdout: '{"ok":true,"result":{"threads":["cht_1"]}}\n', stderr: '' })
        );
        expect(text).toContain('["task_list"]');

        // The session is over: its credential with it.
        expect(
            (await fetch(`${access.cli?.url}/cli/tools`, { headers: { authorization: `Bearer ${access.cli?.auth}` } }))
                .status
        ).toBe(401);
    });

    test("without shell commands gets none of the variables, and the daemon's own are never passed on", async () => {
        for (const tools of [[plain], []]) {
            const { events } = await session(
                'env CLOWDY_CLI_URL\nenv CLOWDY_CLI_AUTH\nenv CLOWDY_CLI\nenv PATH',
                tools
            );
            const text = textOf(events);

            expect(text).toContain('CLOWDY_CLI_URL=CLOWDY_CLI_AUTH=CLOWDY_CLI=PATH=');
            expect(text).not.toContain(shim.dir);
        }
    });

    test.each(PROTOCOLS)('over %s, a session of shell commands only names no MCP server', async protocol => {
        const { events } = await session('info', [listing], { protocol });

        expect(JSON.parse(textOf(events))).toMatchObject({ servers: [] });
    });

    test('an agent started again on another protocol gets a new credential, and the first one stops working', async () => {
        let first: number | undefined;
        const registered: ReturnType<ToolBridge['register']>[] = [];
        const probe = command('thread_list', async () => {
            first = (
                await fetch(`${registered[0].cli?.url}/cli/tools`, {
                    headers: { authorization: `Bearer ${registered[0].cli?.auth}` },
                })
            ).status;

            return 'listed';
        });
        // The v1 fake agent asked for v2 answers with version 1, so the engine starts it again on v1.
        const { events } = await session(
            'env CLOWDY_CLI_AUTH\nshell clowdy thread list',
            [probe],
            { protocol: 'v2', args: [FAKE_AGENT] },
            registered
        );

        expect(registered).toHaveLength(2);
        expect(textOf(events)).toContain(`CLOWDY_CLI_AUTH=${registered[1].cli?.auth}`);
        expect(textOf(events)).toContain('"stdout":"listed\\n"');
        expect(first).toBe(401);
    });
});
