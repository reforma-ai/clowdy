import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { AutomationTriggerData } from '@clowdy/protocol';

/** Maximum UTF-8 bytes kept in memory and persisted as `outputTail` on a step row. */
export const MAX_SCRIPT_OUTPUT_TAIL_BYTES = 8 * 1024;
/** Maximum bytes written to a single script log file on disk (4 MiB). */
const MAX_SCRIPT_LOG_FILE_BYTES = 4 * 1024 * 1024;

/** Internal Clowdy credentials stripped from script environments so scripts cannot impersonate an agent session. */
const STRIPPED_ENV_KEYS = [
    'CLOWDY_CLI_AUTH',
    'CLOWDY_CLI_URL',
    'CLOWDY_TOOLS_TOKEN',
    'CLOWDY_TOOLS_URL',
    'CLOWDY_TOKEN',
    'CLOWDY_SESSION_TOKEN',
];

export interface ScriptContextPayload {
    runId: string;
    automation: string;
    step: string;
    subject: string;
    folder: string;
    trigger: AutomationTriggerData;
    results: Record<string, string>;
}

export interface RunScriptInput {
    dataDir: string;
    runId: string;
    stepId: string;
    command: string;
    cwd: string;
    timeoutMs: number;
    graceMs: number;
    context: ScriptContextPayload;
    signal: AbortSignal;
    onSpawn?: (kill: () => void) => void;
}

export interface RunScriptResult {
    exitCode: number | null;
    signal?: string;
    timedOut: boolean;
    cancelled: boolean;
    logPath: string;
    outputTail: string;
}

export function scriptLogPath(dataDir: string, runId: string, stepId: string): string {
    return join(dataDir, 'automation-logs', runId, `${stepId}.log`);
}

export function scriptContextPath(dataDir: string, runId: string, stepId: string): string {
    return join(dataDir, 'automation-logs', runId, `${stepId}.context.json`);
}

function buildScriptEnv(contextFile: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        if (STRIPPED_ENV_KEYS.includes(key)) continue;
        env[key] = value;
    }
    env.CLOWDY_CONTEXT = contextFile;
    return env;
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
    try {
        if (process.platform !== 'win32') {
            process.kill(-pid, signal);
        } else {
            process.kill(pid, signal);
        }
    } catch {
        try {
            process.kill(pid, signal);
        } catch {
            // Process already exited.
        }
    }
}

/**
 * Executes a shell script step with the daemon user's rights, writing `CLOWDY_CONTEXT` as a credential-free JSON file,
 * streaming stdout and stderr to a log file, and enforcing timeout and cancellation across the process group.
 */
export async function runAutomationScript(input: RunScriptInput): Promise<RunScriptResult> {
    const logPath = scriptLogPath(input.dataDir, input.runId, input.stepId);
    const contextFile = scriptContextPath(input.dataDir, input.runId, input.stepId);
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(contextFile, `${JSON.stringify(input.context, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

    if (input.signal.aborted) {
        return { exitCode: null, timedOut: false, cancelled: true, logPath, outputTail: '' };
    }

    const logStream = createWriteStream(logPath, { flags: 'w', mode: 0o600 });
    let writtenBytes = 0;
    let truncatedFile = false;
    const tailChunks: Buffer[] = [];
    let tailBytes = 0;

    const appendOutput = (chunk: Buffer) => {
        if (writtenBytes < MAX_SCRIPT_LOG_FILE_BYTES) {
            const remaining = MAX_SCRIPT_LOG_FILE_BYTES - writtenBytes;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            logStream.write(slice);
            writtenBytes += slice.length;
            if (chunk.length > remaining && !truncatedFile) {
                truncatedFile = true;
                logStream.write('\n[... log truncated at 4 MiB ...]\n');
            }
        }
        tailChunks.push(chunk);
        tailBytes += chunk.length;
        while (tailBytes > MAX_SCRIPT_OUTPUT_TAIL_BYTES * 2 && tailChunks.length > 1) {
            const dropped = tailChunks.shift()!;
            tailBytes -= dropped.length;
        }
    };

    const shell =
        process.platform === 'win32'
            ? { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', input.command] }
            : { cmd: '/bin/sh', args: ['-c', input.command] };

    const child = spawn(shell.cmd, shell.args, {
        cwd: input.cwd,
        env: buildScriptEnv(contextFile),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
    });

    let timedOut = false;
    let cancelled = false;
    let killed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const terminate = () => {
        if (killed || child.pid === undefined) return;
        killed = true;
        killProcessTree(child.pid, 'SIGTERM');
        killTimer = setTimeout(
            () => {
                if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
                    killProcessTree(child.pid, 'SIGKILL');
                }
            },
            Math.max(200, input.graceMs)
        );
        killTimer.unref?.();
    };

    input.onSpawn?.(terminate);

    const onAbort = () => {
        cancelled = true;
        terminate();
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(
        () => {
            timedOut = true;
            terminate();
        },
        Math.max(1, input.timeoutMs)
    );
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => appendOutput(chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendOutput(chunk));

    const outcome = await new Promise<{ exitCode: number | null; signal?: string }>(resolve => {
        child.once('error', error => {
            appendOutput(Buffer.from(`${error.message}\n`, 'utf8'));
            resolve({ exitCode: 1 });
        });
        child.once('close', (code, sig) => {
            resolve({ exitCode: code, ...(sig && { signal: sig }) });
        });
    });

    clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    input.signal.removeEventListener('abort', onAbort);

    await new Promise<void>(resolve => {
        logStream.end(() => resolve());
    });

    const combined = Buffer.concat(tailChunks);
    const tailBuf =
        combined.length > MAX_SCRIPT_OUTPUT_TAIL_BYTES
            ? combined.subarray(combined.length - MAX_SCRIPT_OUTPUT_TAIL_BYTES)
            : combined;
    const outputTail = tailBuf.toString('utf8').trim();

    return {
        exitCode: outcome.exitCode,
        ...(outcome.signal && { signal: outcome.signal }),
        timedOut,
        cancelled,
        logPath,
        outputTail,
    };
}

/** Reads the tail of a script step's log file for `clowdy automation log`. */
export function readScriptLog(logPath: string | undefined, tailLines = 200): { content: string; truncated: boolean } {
    if (!logPath || !existsSync(logPath)) {
        return { content: '', truncated: false };
    }
    const raw = readFileSync(logPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    if (lines.length <= tailLines) {
        return { content: raw, truncated: false };
    }
    return { content: lines.slice(-tailLines).join('\n'), truncated: true };
}
