import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import {
    daemonDataDir,
    isTerminalRunStatus,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    ROUTES,
    SSE_EVENT,
    SSE_RESYNC_EVENT,
    shownRunStatus,
} from '@clowdy/protocol';

import { infoPath } from '../instance';

import type { IncomingMessage } from 'node:http';
import type {
    Chat,
    ClowdyEvent,
    CommandResult,
    DaemonInfo,
    Health,
    ProjectSnapshot,
    RootSnapshot,
    RunStatus,
    StreamItem,
} from '@clowdy/protocol';
import type { CliIo } from './clowdy';

export const LOCAL_CLI_HELP = `Usage: clowdy <command> [options]

Commands for a local terminal:
  spaces [--json]      List the Spaces on this device
  run --space ID --agent ID (--prompt TEXT | --prompt-file PATH) [--timeout SECONDS] [--json | --events]
                       Start a new chat and wait for its reply

The command installed from Desktop Settings starts the daemon if needed.
Other launchers need a running daemon. Use --prompt-file - for stdin.
--json prints one result. --events prints JSON Lines for this run, ending with the result.
--timeout defaults to 600 seconds. Closing the terminal or timing out leaves the chat running.`;

const commonOptions = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const;
const runOptions = {
    ...commonOptions,
    space: { type: 'string' },
    agent: { type: 'string' },
    prompt: { type: 'string' },
    'prompt-file': { type: 'string' },
    timeout: { type: 'string' },
    events: { type: 'boolean' },
} as const;

// Use a direct HTTP connection. The bearer must never pass through an environment proxy or redirect.
function loopback(port: number, path: string, token?: string, body?: string, signal = AbortSignal.timeout(10_000)) {
    return new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
            {
                hostname: '127.0.0.1',
                port,
                path,
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    ...(token !== undefined && {
                        authorization: `Bearer ${token}`,
                        [PROTOCOL_HEADER]: PROTOCOL_VERSION,
                    }),
                    ...(body !== undefined && { 'content-type': 'application/json' }),
                },
                signal,
            },
            resolve
        );
        req.once('error', reject);
        req.end(body);
    });
}

async function locateDaemon(dir: string): Promise<DaemonInfo | undefined> {
    let info: DaemonInfo;
    let health: Health;
    try {
        info = JSON.parse(await readFile(infoPath(dir), 'utf8')) as DaemonInfo;
        if (
            !Number.isInteger(info.port) ||
            info.port < 1 ||
            info.port > 65535 ||
            typeof info.token !== 'string' ||
            !info.token
        )
            return undefined;
        health = await readJson<Health>(await loopback(info.port, ROUTES.health));
        if (!health.ok || health.pid !== info.pid || health.startedAt !== info.startedAt) return undefined;
    } catch {
        return undefined;
    }
    if (health.protocol !== PROTOCOL_VERSION)
        throw new Error('The CLI and daemon use different protocol versions. Update Clowdy');
    return info;
}

async function startDesktopDaemon(executable: string, env: CliIo['env'], dir: string): Promise<void> {
    await new Promise<void>(resolve => {
        const child = spawn(executable, ['--start-cli-daemon'], {
            cwd: dirname(executable),
            env: { ...env, CLOWDY_DATA_DIR: dir, CLOWDY_CLI_DESKTOP: undefined, ELECTRON_RUN_AS_NODE: undefined },
            stdio: 'ignore',
            windowsHide: true,
            timeout: 45_000,
            killSignal: 'SIGKILL',
        });
        child.once('error', () => resolve());
        child.once('close', () => resolve());
    });
}

async function connect(env: CliIo['env']) {
    const dir = daemonDataDir({ platform: process.platform, home: homedir(), env });
    let info = await locateDaemon(dir);
    const desktop = env.CLOWDY_CLI_DESKTOP;
    if (!info && desktop && isAbsolute(desktop) && !env.CLOWDY_CLI_AUTH && !env.CLOWDY_CLI_URL) {
        await startDesktopDaemon(desktop, env, dir);
        info = await locateDaemon(dir);
        if (!info) throw new Error('Could not start the local Clowdy daemon. Open Clowdy and try again');
    }
    if (!info)
        throw new Error('The local Clowdy daemon is unavailable. Start Clowdy or run clowdy-server start on Linux');

    return (path: string, body?: string, signal?: AbortSignal) => loopback(info.port, path, info.token, body, signal);
}

type Device = Awaited<ReturnType<typeof connect>>;

async function readJson<T>(response: IncomingMessage): Promise<T> {
    let text = '';
    for await (const chunk of response.setEncoding('utf8')) text += chunk;
    return JSON.parse(text) as T;
}

async function get<T>(device: Device, path: string): Promise<T> {
    const response = await device(path);
    if (response.statusCode !== 200) {
        response.destroy();
        throw new Error(`The daemon refused ${path} (HTTP ${response.statusCode})`);
    }
    return readJson<T>(response);
}

async function command<T>(
    device: Device,
    type: 'chat.create' | 'chat.send',
    payload: Record<string, string>
): Promise<T> {
    const response = await device(
        ROUTES.commands,
        JSON.stringify({ type, requestId: crypto.randomUUID(), ...payload })
    );
    const answer = await readJson<CommandResult<T>>(response);
    if (!answer.ok) throw new Error(answer.error.message);
    return answer.data;
}

/** The daemon's event endpoint writes one JSON record per data line and uses LF across platforms. */
async function* events(response: IncomingMessage): AsyncGenerator<ClowdyEvent['data']> {
    if (response.statusCode !== 200) {
        response.destroy();
        throw new Error(`The daemon event stream could not be opened (HTTP ${response.statusCode})`);
    }
    let partial = '';
    let name = '';
    for await (const chunk of response.setEncoding('utf8')) {
        const lines = (partial + chunk).split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
            if (line === '') name = '';
            else if (line.startsWith('event: ')) name = line.slice(7);
            else if (name === SSE_EVENT && line.startsWith('data: ')) {
                yield (JSON.parse(line.slice(6)) as ClowdyEvent).data;
            } else if (name === SSE_RESYNC_EVENT) {
                throw new Error(
                    'The event stream can no longer be resumed. Open the chat in Clowdy for its current state'
                );
            }
        }
    }
}

async function lastReply(device: Device, runId: string): Promise<string> {
    const items = await get<StreamItem[]>(device, ROUTES.runItems(runId));
    const turn = items.slice(items.findLastIndex(item => item.body.kind === 'user') + 1);
    const reply = turn.findLast(
        ({ body }) => body.kind === 'assistant' && body.done && body.presentation !== 'progress' && body.text.trim()
    )?.body;
    return reply?.kind === 'assistant' ? reply.text.trim() : '';
}

export async function runLocalCli(args: readonly string[], io: CliIo): Promise<number> {
    const [name, ...rest] = args;
    const json = (value: unknown) => io.stdout(JSON.stringify(value));
    let ids: { chatId?: string; runId?: string } = {};
    let status: RunStatus | undefined;
    let exit = 2;
    let timeoutSignal: AbortSignal | undefined;
    try {
        if (name === 'spaces') {
            const { values } = parseArgs({ args: rest, options: commonOptions });
            if (values.help) {
                await io.stdout(LOCAL_CLI_HELP);
                return 0;
            }
            exit = 4;
            const device = await connect(io.env);
            exit = 1;
            const { projects } = await get<RootSnapshot>(device, ROUTES.snapshot);
            const spaces = projects.map(({ id, name }) => ({ id, name }));
            if (values.json) await json({ ok: true, result: spaces });
            else await io.stdout(spaces.map(space => `${space.id}\t${space.name}`).join('\n'));
            return 0;
        }

        const { values } = parseArgs({ args: rest, options: runOptions });
        if (values.help) {
            await io.stdout(LOCAL_CLI_HELP);
            return 0;
        }
        const { space, agent, prompt: inlinePrompt, 'prompt-file': promptFile } = values;
        const timeout = Number(values.timeout ?? 600);
        if (!space || !agent || (inlinePrompt === undefined) === (promptFile === undefined)) {
            throw new Error('Provide --space, --agent and either --prompt or --prompt-file');
        }
        if (values.events && values.json) throw new Error('Choose either --events or --json');
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400)
            throw new Error('--timeout must be 1 to 86400 seconds');
        const prompt = promptFile === undefined ? inlinePrompt : await io.readText(promptFile);
        if (!prompt?.trim()) throw new Error('Provide a non-empty prompt');

        exit = 4;
        const device = await connect(io.env);
        exit = 1;
        const { cursor } = await get<ProjectSnapshot>(device, ROUTES.projectSnapshot(space));
        const { chat } = await command<{ chat: Chat }>(device, 'chat.create', {
            projectId: space,
            engine: agent,
            mode: 'default',
        });
        ids = { chatId: chat.id };
        const { runId } = await command<{ runId: string }>(device, 'chat.send', { chatId: chat.id, text: prompt });
        ids.runId = runId;
        if (values.events) await json({ type: 'started', ...ids });
        else if (!values.json) await io.stderr(`Chat ${chat.id}`);

        timeoutSignal = AbortSignal.timeout(timeout * 1000);
        const path = `${ROUTES.events}?${new URLSearchParams({ cursor: String(cursor), projectId: space })}`;
        for await (const event of events(await device(path, undefined, timeoutSignal))) {
            if (event.type === 'stream.item' && event.item.runId === runId && values.events) {
                await json({ type: 'item', item: event.item });
            }
            if (event.type !== 'run.upserted' || event.run.id !== runId) continue;
            status = shownRunStatus(event.run);
            if (values.events) await json({ type: 'status', status });
            if (status === 'succeeded') {
                const text = event.run.result?.trim() || (await lastReply(device, runId));
                const result = { ...ids, status, text };
                if (values.events) await json({ type: 'result', ok: true, result });
                else if (values.json) await json({ ok: true, result });
                else await io.stdout(result.text);
                return 0;
            }
            if (status === 'waiting_user') throw new Error('The chat needs your input. Open it in Clowdy to continue');
            if (isTerminalRunStatus(status)) throw new Error(event.run.error ?? `The run ended with status ${status}`);
        }
        throw new Error('The daemon event stream ended before the run finished');
    } catch (error) {
        const message = timeoutSignal?.aborted
            ? 'Timed out waiting for the chat. The agent can continue in Clowdy'
            : (error as Error).message;
        const failure = {
            ok: false,
            error: { code: exit === 2 ? 'usage' : exit === 4 ? 'unreachable' : 'run_failed', message },
            ...ids,
            ...(status && { status }),
        };
        if (rest.includes('--events')) await json({ type: 'result', ...failure });
        else if (rest.includes('--json')) await json(failure);
        await io.stderr(`${message}${ids.chatId ? ` (chat ${ids.chatId})` : ''}`);
        return exit;
    }
}
