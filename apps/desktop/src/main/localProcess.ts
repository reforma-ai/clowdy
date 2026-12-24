import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { PROTOCOL_HEADER } from '@clowdy/protocol';

import { getLoopback } from './remote/probe';

/** Environment variables that only apply inside Electron and must not leak into detached local processes. */
const ELECTRON_VARIABLES = new Set(['CHROME_DESKTOP', 'CHROME_CRASHPAD_PIPE_NAME']);

/**
 * Copies `env` without undefined values or Electron/Chrome internal variables (`ELECTRON_*`, `CHROME_DESKTOP`,
 * `CHROME_CRASHPAD_PIPE_NAME`) so detached daemon and backend processes inherit a clean runtime environment.
 */
export function sanitizeSpawnEnv(env: NodeJS.ProcessEnv, extraExcluded?: ReadonlySet<string>): Record<string, string> {
    const result: Record<string, string> = {};

    for (const [name, value] of Object.entries(env)) {
        const upper = name.toUpperCase();

        if (
            value !== undefined &&
            !upper.startsWith('ELECTRON_') &&
            !ELECTRON_VARIABLES.has(upper) &&
            !extraExcluded?.has(upper)
        ) {
            result[name] = value;
        }
    }

    return result;
}

/** How a launched detached process ended. `error` is set when it could not be started at all. */
export interface DetachedProcessExit {
    code: number | null;
    error?: string;
}

export interface DetachedProcessLaunch {
    command: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string>;
    /** Opened for append; stdout and stderr go here. */
    logPath: string;
    /** Human-readable process label for the log header (e.g. `daemon` or `backend`). */
    label: string;
}

/**
 * Spawns a detached local process (`setsid` on POSIX, hidden window on Windows) whose output is appended to `logPath`
 * and whose handle is unreferenced so it survives app shutdown. Settles when the child exits or fails to spawn.
 */
export function launchDetachedProcess({
    command,
    args,
    cwd,
    env,
    logPath,
    label,
}: DetachedProcessLaunch): Promise<DetachedProcessExit> {
    mkdirSync(path.dirname(logPath), { recursive: true });

    const log = openSync(logPath, 'a');

    try {
        writeSync(log, `\n--- ${new Date().toISOString()} Clowdy starts the ${label}: ${command} ${args.join(' ')}\n`);

        const child = spawn(command, [...args], {
            cwd,
            env,
            detached: true,
            stdio: ['ignore', log, log],
            windowsHide: true,
        });

        child.unref();

        return new Promise(resolve => {
            child.once('error', error => resolve({ code: null, error: error.message }));
            child.once('exit', code => resolve({ code }));
        });
    } finally {
        closeSync(log);
    }
}

/** Parses `text` as a plain JSON object, returning `undefined` for missing text, invalid JSON, arrays, or primitives. */
export function parseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
    if (text === undefined) return undefined;

    try {
        const value: unknown = JSON.parse(text);

        return typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    } catch {
        return undefined;
    }
}

export interface LoopbackJsonProbeOptions<T = Record<string, unknown>> {
    host?: string;
    port: number;
    path: string;
    headers?: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    maxBytes?: number;
    acceptStatus?: (status: number) => boolean;
    parse?: (raw: Record<string, unknown>, text: string) => T | undefined;
}

/**
 * Performs a plain `node:http` GET against a loopback address (bypassing proxies) and parses a bounded JSON object
 * response. Resolves `undefined` on any transport failure, timeout, rejected status, oversized body, or invalid JSON.
 */
export async function probeLoopbackJson<T = Record<string, unknown>>({
    host = '127.0.0.1',
    port,
    path: route,
    headers,
    timeoutMs,
    signal,
    maxBytes = 16 * 1024,
    acceptStatus = status => status === 200,
    parse,
}: LoopbackJsonProbeOptions<T>): Promise<T | undefined> {
    const answer = await getLoopback(port, route, { host, headers, timeoutMs, signal, maxBytes });

    if (answer.kind !== 'answer' || !acceptStatus(answer.status)) return undefined;

    const raw = parseJsonObject(answer.body);

    if (!raw) return undefined;

    return parse ? parse(raw, answer.body) : (raw as T);
}

export interface WaitForDetachedStartOptions<T> {
    exited: Promise<DetachedProcessExit>;
    check: () => Promise<T | undefined>;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    pollIntervalMs: number;
    exitGraceMs: number;
}

/**
 * Polls `check()` until a newly launched detached process answers or the startup deadline expires.
 * When the child exits early (e.g. losing a lock race to another starting copy), shortens the remaining deadline to
 * `exitGraceMs` (or immediately on spawn error) so the winner can still be discovered without waiting the full timeout.
 */
export async function waitForDetachedStart<T>({
    exited,
    check,
    now,
    sleep,
    timeoutMs,
    pollIntervalMs,
    exitGraceMs,
}: WaitForDetachedStartOptions<T>): Promise<
    { kind: 'ready'; value: T } | { kind: 'failed'; exit?: DetachedProcessExit }
> {
    let deadline = now() + timeoutMs;
    let exit: DetachedProcessExit | undefined;

    void exited.then(result => {
        exit = result;
        // A process that never started cannot have lost the race for the lock.
        deadline = Math.min(deadline, now() + (result.error ? 0 : exitGraceMs));
    });

    while (now() < deadline) {
        const found = await check();

        if (found !== undefined) return { kind: 'ready', value: found };

        await sleep(pollIntervalMs);
    }

    return { kind: 'failed', exit };
}

export type DaemonCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

/** The daemon's API from main, by the address `daemon.json` gave. */
export function daemonCaller(info: { port: number; token: string; protocol: number }): DaemonCall {
    return async (method, urlPath, body) => {
        const response = await fetch(`http://127.0.0.1:${info.port}${urlPath}`, {
            method,
            headers: {
                authorization: `Bearer ${info.token}`,
                [PROTOCOL_HEADER]: String(info.protocol),
                ...(body !== undefined && { 'content-type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
            redirect: 'manual',
        });

        return { status: response.status, body: await response.json().catch(() => null) };
    };
}
