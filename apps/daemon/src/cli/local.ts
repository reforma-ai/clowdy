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
    Run,
    RunStatus,
    StreamItem,
} from '@clowdy/protocol';
import type { CliIo } from './clowdy';

export const LOCAL_CLI_HELP = `Usage: clowdy <command> [options]

Commands for a local terminal:
  spaces [--json]      List the Spaces on this device
  run --space ID --agent ID (--prompt TEXT | --prompt-file PATH) [--detach | --timeout SECONDS] [--json | --events]
                       Start a new chat and normally wait for its reply
  status --space ID --chat ID [--json]
                       Read the chat's current status
  wait --space ID --chat ID [--timeout SECONDS] [--json | --events]
                       Wait for the run to finish or read its stored reply
  send --space ID --chat ID (--prompt TEXT | --prompt-file PATH) [--detach | --timeout SECONDS] [--json | --events]
                       Send a follow-up after the previous run finishes

The command installed from Desktop Settings starts the daemon if needed.
Other launchers need a running daemon. Use --prompt-file - for stdin.
--json prints one result. --events prints JSON Lines for this run, ending with the result.
--detach prints the chat ID immediately, or both IDs with --json. It cannot be combined with --events.
--timeout defaults to 600 seconds. Closing the terminal or timing out leaves the chat running.`;

const commonOptions = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const;
const statusOptions = { ...commonOptions, space: { type: 'string' }, chat: { type: 'string' } } as const;
const waitOptions = { timeout: { type: 'string' }, events: { type: 'boolean' } } as const;
const startOptions = {
    ...commonOptions,
    ...waitOptions,
    detach: { type: 'boolean' },
    space: { type: 'string' },
    prompt: { type: 'string' },
    'prompt-file': { type: 'string' },
} as const;
const localOptions = {
    spaces: commonOptions,
    run: { ...startOptions, agent: { type: 'string' } },
    status: statusOptions,
    wait: { ...statusOptions, ...waitOptions },
    send: { ...startOptions, chat: { type: 'string' } },
} as const;
type LocalOptions = typeof localOptions.run & typeof localOptions.wait;
type LocalValues = { [Key in keyof LocalOptions]?: LocalOptions[Key]['type'] extends 'string' ? string : boolean };

export function isLocalCliCommand(name: string | undefined): name is keyof typeof localOptions {
    return name !== undefined && Object.hasOwn(localOptions, name);
}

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
    type: 'chat.create' | 'chat.send' | 'automation.cancel' | 'automation.retry',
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

async function lastReply(device: Device, run: Run): Promise<string> {
    const items = (await get<StreamItem[]>(device, ROUTES.runItems(run.id))).filter(
        item =>
            (run.activeSince === undefined || item.at >= run.activeSince) &&
            (run.finishedAt === undefined || item.at <= run.finishedAt)
    );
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
        if (!isLocalCliCommand(name)) throw new Error('Unknown local CLI command');
        // The parser validates the values against the selected command's options.
        const values = parseArgs({
            args: rest,
            options: localOptions[name],
        }).values as LocalValues;
        if (values.help) {
            await io.stdout(LOCAL_CLI_HELP);
            return 0;
        }
        if (name === 'spaces') {
            exit = 4;
            const device = await connect(io.env);
            exit = 1;
            const { projects } = await get<RootSnapshot>(device, ROUTES.snapshot);
            const spaces = projects.map(({ id, name }) => ({ id, name }));
            if (values.json) await json({ ok: true, result: spaces });
            else await io.stdout(spaces.map(space => `${space.id}\t${space.name}`).join('\n'));
            return 0;
        }

        const { space, chat: chatId, agent, prompt: inlinePrompt, 'prompt-file': promptFile } = values;
        const timeout = Number(values.timeout ?? 600);
        if (!space) throw new Error('Provide --space');
        if (name === 'run' && !agent) throw new Error('Provide --agent');
        if (name !== 'run' && !chatId) throw new Error('Provide --chat');
        const startsTurn = name === 'run' || name === 'send';
        if (startsTurn && (inlinePrompt === undefined) === (promptFile === undefined)) {
            throw new Error('Provide either --prompt or --prompt-file');
        }
        if (values.events && values.json) throw new Error('Choose either --events or --json');
        if (values.detach && (values.events || values.timeout !== undefined)) {
            throw new Error('--detach cannot be combined with --events or --timeout');
        }
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400)
            throw new Error('--timeout must be 1 to 86400 seconds');
        const prompt = promptFile === undefined ? inlinePrompt : await io.readText(promptFile);
        if (startsTurn && !prompt?.trim()) throw new Error('Provide a non-empty prompt');

        exit = 4;
        const device = await connect(io.env);
        exit = 1;
        const snapshot = await get<ProjectSnapshot>(device, ROUTES.projectSnapshot(space));
        let cursor = snapshot.cursor;
        let initialRun: Run | undefined;
        if (name === 'run') {
            const { chat } = await command<{ chat: Chat }>(device, 'chat.create', {
                projectId: space,
                engine: agent!,
                mode: 'default',
            });
            ids = { chatId: chat.id };
            const { runId } = await command<{ runId: string }>(device, 'chat.send', { chatId: chat.id, text: prompt! });
            ids.runId = runId;
        } else {
            const chat = snapshot.chats.find(chat => chat.id === chatId && !chat.parentChatId);
            if (!chat) throw new Error('The Space has no root chat with that ID');
            if (name === 'send') {
                ids = { chatId: chat.id };
                const accepted = await command<{ runId: string; cursor: number }>(device, 'chat.send', {
                    chatId: chat.id,
                    text: prompt!,
                    mode: 'idle',
                });
                ids.runId = accepted.runId;
                cursor = accepted.cursor;
            } else {
                initialRun = snapshot.runs.find(run => run.id === chat.orchestratorRunId);
                ids = { chatId: chat.id, runId: initialRun?.id };
            }
        }
        if (values.detach) {
            if (values.json) await json({ ok: true, result: ids });
            else await io.stdout(ids.chatId!);
            return 0;
        }
        if (name === 'status') {
            const currentStatus = initialRun ? shownRunStatus(initialRun) : 'not_started';
            if (values.json) await json({ ok: true, result: { ...ids, status: currentStatus } });
            else await io.stdout(currentStatus);
            return 0;
        }
        const { runId } = ids;
        if (!runId) throw new Error('The chat has not started');
        if (values.events) await json({ type: 'started', ...ids });
        else if (!values.json && startsTurn) await io.stderr(`Chat ${ids.chatId}`);

        const readResult = async (run: Run) => {
            status = shownRunStatus(run);
            if (values.events) await json({ type: 'status', status });
            if (status === 'waiting_user') throw new Error('The chat needs your input. Open it in Clowdy to continue');
            if (!isTerminalRunStatus(status)) return false;
            if (status !== 'succeeded') throw new Error(run.error ?? `The run ended with status ${status}`);
            const text = run.result?.trim() ?? (await lastReply(device, run));
            const result = { ...ids, status, text };
            if (values.events) await json({ type: 'result', ok: true, result });
            else if (values.json) await json({ ok: true, result });
            else await io.stdout(result.text);
            return true;
        };

        if (initialRun && (await readResult(initialRun))) return 0;
        timeoutSignal = AbortSignal.timeout(timeout * 1000);
        const path = `${ROUTES.events}?${new URLSearchParams({ cursor: String(cursor), projectId: space })}`;
        for await (const event of events(await device(path, undefined, timeoutSignal))) {
            if (event.type === 'stream.item' && event.item.runId === runId && values.events) {
                await json({ type: 'item', item: event.item });
            }
            if (event.type === 'run.upserted' && event.run.id === runId && (await readResult(event.run))) return 0;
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

const LOCAL_AUTOMATION_HELP = `Usage: clowdy automation <command> [arguments] [options]

Commands for a local terminal:
  check --file <path|-> [--space ID] [--json]
  run --file <path|-> [--space ID] [--run-id ID] [--subject TEXT] [--json]
  runs [--space ID] [--state STATE] [--name NAME] [--limit N] [--cursor TOKEN] [--json]
  run-get <run> [--json]
  log <run> <step> [--tail N] [--json]
  cancel <run> [--reason TEXT] [--json]
  retry <run> [--json]

If --space is omitted and only one non-personal Space exists, it is used automatically.`;

/** Runs `clowdy automation ...` directly from a local terminal against the local daemon. */
export async function runLocalAutomationCli(argv: readonly string[], io: CliIo): Promise<number> {
    const wantsJson = argv.includes('--json');
    const jsonOut = (value: unknown) => io.stdout(JSON.stringify(value));
    const sub = argv[0];
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
        await io.stdout(LOCAL_AUTOMATION_HELP);
        return 0;
    }
    const rest = argv.slice(1);
    if (rest.includes('--help') || rest.includes('-h')) {
        await io.stdout(LOCAL_AUTOMATION_HELP);
        return 0;
    }

    let exit = 1;
    try {
        const { values, positionals } = parseArgs({
            args: [...rest],
            allowPositionals: true,
            strict: true,
            options: {
                json: { type: 'boolean' },
                help: { type: 'boolean', short: 'h' },
                file: { type: 'string' },
                space: { type: 'string' },
                'run-id': { type: 'string' },
                subject: { type: 'string' },
                state: { type: 'string' },
                name: { type: 'string' },
                limit: { type: 'string' },
                cursor: { type: 'string' },
                tail: { type: 'string' },
                reason: { type: 'string' },
            },
        });

        const resolveSpace = async (device: Device): Promise<string> => {
            if (values.space) return values.space;
            const snapshot = await get<RootSnapshot>(device, ROUTES.snapshot);
            const nonPersonal = snapshot.projects.filter(p => !p.personal);
            if (nonPersonal.length === 1) return nonPersonal[0]!.id;
            if (snapshot.projects.length === 1) return snapshot.projects[0]!.id;
            exit = 2;
            throw new Error('Pass --space <id> to choose which Space to use');
        };

        const postJson = async <T>(device: Device, path: string, body: unknown): Promise<T> => {
            const response = await device(path, JSON.stringify(body));
            const text = await (async () => {
                let acc = '';
                for await (const chunk of response.setEncoding('utf8')) acc += chunk;
                return acc;
            })();
            const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
            if (response.statusCode && response.statusCode >= 400) {
                const msg =
                    (parsed.error as { message?: string } | undefined)?.message ??
                    (typeof parsed.message === 'string' ? parsed.message : `HTTP ${response.statusCode}`);
                throw new Error(msg);
            }
            return parsed as T;
        };

        let device: Device;
        try {
            device = await connect(io.env);
        } catch (error) {
            exit = 4;
            throw error;
        }

        let result: unknown;
        switch (sub) {
            case 'check': {
                if (!values.file) {
                    exit = 2;
                    throw new Error('Missing --file <path|->');
                }
                const yaml = await io.readText(values.file);
                const space = await resolveSpace(device);
                result = await postJson(device, `/v1/projects/${encodeURIComponent(space)}/automations/check`, {
                    yaml,
                });
                break;
            }
            case 'run': {
                if (!values.file) {
                    exit = 2;
                    throw new Error('Missing --file <path|->');
                }
                const yaml = await io.readText(values.file);
                const space = await resolveSpace(device);
                result = await postJson(device, `/v1/projects/${encodeURIComponent(space)}/automations/run`, {
                    yaml,
                    ...(values['run-id'] && { runId: values['run-id'] }),
                    ...(values.subject && { subject: values.subject }),
                });
                break;
            }
            case 'runs': {
                const space = await resolveSpace(device);
                const params = new URLSearchParams();
                if (values.state) params.set('state', values.state);
                if (values.name) params.set('name', values.name);
                if (values.limit) params.set('limit', values.limit);
                if (values.cursor) params.set('cursor', values.cursor);
                const qs = params.toString();
                result = await get(device, `${ROUTES.projectAutomationRuns(space)}${qs ? `?${qs}` : ''}`);
                break;
            }
            case 'run-get': {
                const runId = positionals[0];
                if (!runId) {
                    exit = 2;
                    throw new Error('Missing <run>');
                }
                result = await get(device, ROUTES.automationRun(runId));
                break;
            }
            case 'log': {
                const [runId, stepId] = positionals;
                if (!runId || !stepId) {
                    exit = 2;
                    throw new Error('Missing <run> <step>');
                }
                const qs = values.tail ? `?tail=${encodeURIComponent(values.tail)}` : '';
                result = await get(device, `${ROUTES.automationStepLog(runId, stepId)}${qs}`);
                break;
            }
            case 'cancel': {
                const runId = positionals[0];
                if (!runId) {
                    exit = 2;
                    throw new Error('Missing <run>');
                }
                result = await command(device, 'automation.cancel', {
                    runId,
                    ...(values.reason && { reason: values.reason }),
                });
                break;
            }
            case 'retry': {
                const runId = positionals[0];
                if (!runId) {
                    exit = 2;
                    throw new Error('Missing <run>');
                }
                result = await command(device, 'automation.retry', { runId });
                break;
            }
            default: {
                exit = 2;
                throw new Error(`Unknown automation command "${sub}"`);
            }
        }

        await (wantsJson ? jsonOut({ ok: true, result }) : io.stdout(JSON.stringify(result, null, 2)));
        return 0;
    } catch (error) {
        const message = (error as Error).message;
        const code = exit === 2 ? 'usage' : exit === 4 ? 'unreachable' : 'refused';
        if (wantsJson) await jsonOut({ ok: false, error: { code, message } });
        await io.stderr(message);
        return exit;
    }
}
