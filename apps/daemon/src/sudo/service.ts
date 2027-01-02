import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import {
    SUDO_INVALID_PASSWORD_REASON,
    SUDO_REMEMBERS,
    type SudoApprovalAnswer,
    type SudoApprovalRequest,
    type SudoOrigin,
    type SudoRemember,
} from '@clowdy/protocol';
import { z } from 'zod';

import { conflict, errorMessage, forbidden, invalid, notFound, unavailable } from '../errors';
import { newId } from '../ids';
import { inheritedEnv } from '../process/env';
import {
    isRestrictedSudoEnvName,
    parseSudoInvocation,
    SUDO_CHANNEL_STDERR,
    SUDO_CHANNEL_STDIN,
    SUDO_CHANNEL_STDOUT,
    SUDO_ENV_NAME_RE,
    SUDO_FLOW_ACK_BATCH_BYTES,
    SUDO_FLOW_RESUME_BYTES,
    SUDO_FLOW_WINDOW_BYTES,
    SUDO_SHIM_HEADER,
    type SudoInvocation,
    TRUSTED_SUDO_PATHS,
    verifyTrustedSudoBinary,
} from './parse';

import type { FileSink, Server, ServerWebSocket } from 'bun';

export { SUDO_CHANNEL_STDERR, SUDO_CHANNEL_STDIN, SUDO_CHANNEL_STDOUT, SUDO_SHIM_HEADER, verifyTrustedSudoBinary };

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_SESSION_TTL_MS = 15 * 60_000;
const DEFAULT_VALIDATE_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 1500;
const RESET_TICKET_TIMEOUT_MS = 3_000;
const WS_CHUNK_BYTES = 64 * 1024;
const WS_BACKPRESSURE_HIGH_WATER = 256 * 1024;
const MAX_PRESERVED_ENV_ENTRIES = 256;

const SUDO_RS_PREFIX = Buffer.from('[sudo: ', 'utf8');
const SUDO_RS_SUFFIX = Buffer.from('] Password: ', 'utf8');
const SUDO_RS_SUFFIX_NO_SPACE = Buffer.from('] Password:', 'utf8');

const NOT_ALLOWED_PATTERN =
    /not in the sudoers file|may not run sudo|is not allowed to (?:run|execute)|not allowed to execute|i'm sorry.*afraid i can't do that/i;

const wsClientMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('start'),
        args: z.array(z.string().max(4096)).max(200),
        cwd: z.string().max(4096),
        preservedEnv: z
            .record(z.string().max(256), z.string().max(16_384))
            .refine(record => Object.keys(record).length <= MAX_PRESERVED_ENV_ENTRIES, 'Too many preserved variables')
            .optional(),
    }),
    z.strictObject({
        type: z.literal('stdin-end'),
    }),
    z.strictObject({
        type: z.literal('out-ack'),
        bytes: z
            .number()
            .int()
            .positive()
            .max(16 * 1024 * 1024),
    }),
]);

export type SudoValidationResult =
    | { status: 'ok'; prompted?: boolean }
    | { status: 'invalid_password' }
    | { status: 'not_allowed' }
    | { status: 'timeout' };

export interface SudoExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export interface SudoStdinSink {
    write(chunk: Uint8Array): void | Promise<void>;
    end(): void | Promise<void>;
}

export interface SudoIoStream {
    onReady(): void;
    onStdout(chunk: Uint8Array): void | Promise<void>;
    onStderr(chunk: Uint8Array): void | Promise<void>;
    attachStdin?(sink: SudoStdinSink): () => void;
}

export type SudoCarryResult = { carried: false } | { carried: true; exitCode: number; stdout: string; stderr: string };

export interface SudoCarryInput {
    scopeKey: string;
    origin: SudoOrigin;
    args: readonly string[];
    cwd: string;
    /** Caller environment variables forwarded when `-E` or `--preserve-env` is requested. */
    preservedEnv?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
    /** Allowed remember modes for this request; defaults to `['once']` for installs and `['once', 'session']` for chats. */
    remember?: readonly SudoRemember[];
    /** Wraps only the interactive user approval wait (for example, to park an agent run in `waiting_user`). */
    waitForDecision?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface SudoScopeOptions {
    /** Allowed remember modes; defaults to `['once']` for `install` scopes and `['once', 'session']` for `chat` scopes. */
    remember?: readonly SudoRemember[];
    /** Wraps only the interactive user approval wait (e.g. parking an agent run in `waiting_user`). */
    waitForDecision?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface SudoScopeAccess {
    url: string;
    auth: string;
    dispose(): void;
}

export interface SudoServiceOptions {
    dataDir: string;
    announce: () => void;
    now?: () => number;
    requestTimeoutMs?: number;
    sessionTtlMs?: number;
    validateTimeoutMs?: number;
    /** Explicit path to the `sudo` executable for tests (bypasses root/setuid check). */
    sudoPath?: string;
    /** Local OS username shown in the approval modal. */
    localUser?: string;
    /** Optional test hook replacing `LC_ALL=C <realSudo> -k -S -p <marker> -v` password verification. */
    validatePassword?: (password: string, signal: AbortSignal) => Promise<boolean | SudoValidationResult>;
    /** Optional test hook replacing `<realSudo> -k -S -p <marker> <flags> <env> -- <command>` execution. */
    runSudo?: (
        invocation: SudoInvocation,
        password: string,
        signal?: AbortSignal,
        stream?: SudoIoStream,
        preservedEnv?: Record<string, string>
    ) => Promise<SudoExecResult | number>;
}

type PendingDecision =
    | { kind: 'approved'; password: string; prompted: boolean }
    | { kind: 'denied' }
    | { kind: 'not_allowed' }
    | { kind: 'expired' }
    | { kind: 'cancelled' };

interface PendingEntry {
    request: SudoApprovalRequest;
    scopeKey: string;
    answering: boolean;
    expiredWhileAnswering: boolean;
    controller: AbortController;
    signal: AbortSignal;
    timer: ReturnType<typeof setTimeout>;
    resolve: (decision: PendingDecision) => void;
    cleanup: () => void;
}

interface CachedPassword {
    password: string;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
}

interface RegisteredScope {
    scopeKey: string;
    origin: SudoOrigin;
    remember: SudoRemember[];
    signal: AbortSignal;
    controller: AbortController;
    waitForDecision?: <T>(work: () => Promise<T>) => Promise<T>;
}

interface SudoSocketData {
    scope: RegisteredScope;
    started: boolean;
    closed: boolean;
    controller: AbortController;
    drainWaiters: Set<() => void>;
    outInFlightBytes: number;
    outCreditWaiters: Set<() => void>;
    stdinSink?: SudoStdinSink;
    stdinQueue: Uint8Array[];
    stdinEnded: boolean;
    stdinWriteChain: Promise<void>;
    queuedInChunks: number;
    pendingInAckBytes: number;
}

function defaultLocalUser(): string {
    try {
        return userInfo().username || process.env.USER || 'user';
    } catch {
        return process.env.USER || 'user';
    }
}

function defaultRememberFor(origin: SudoOrigin, requested?: readonly SudoRemember[]): SudoRemember[] {
    if (origin.kind === 'install') {
        return ['once'];
    }
    if (requested && requested.length > 0) {
        return [...requested];
    }
    return [...SUDO_REMEMBERS];
}

/**
 * Finds the trusted real `sudo` executable: checks standard system paths first, then falls back to `PATH`
 * (skipping `<dataDir>/bin` and any Clowdy shim), accepting only root-owned setuid binaries that are not group/world-writable.
 */
export function findRealSudo(dataDir: string, pathEnv = process.env.PATH ?? ''): string | undefined {
    const seen = new Set<string>();

    for (const candidate of TRUSTED_SUDO_PATHS) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        const verified = verifyTrustedSudoBinary(candidate);
        if (verified) return verified;
    }

    const shimDir = join(dataDir, 'bin');
    let physicalShimDir = shimDir;
    try {
        physicalShimDir = realpathSync(shimDir);
    } catch {
        // Shim directory may not exist yet.
    }

    for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
        if (dir === shimDir || dir === physicalShimDir) continue;
        try {
            if (realpathSync(dir) === physicalShimDir) continue;
        } catch {
            // Directory may not exist.
        }
        const candidate = join(dir, 'sudo');
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        const verified = verifyTrustedSudoBinary(candidate);
        if (verified) return verified;
    }

    return undefined;
}

function assertValidCwd(cwd: string): void {
    if (!cwd) {
        throw invalid('Working directory does not exist');
    }
    try {
        if (!statSync(cwd).isDirectory()) {
            throw invalid('Working directory does not exist');
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'CommandError') throw error;
        throw invalid('Working directory does not exist');
    }
}

function filterPreservedEnv(
    invocation: SudoInvocation,
    preservedEnv?: Readonly<Record<string, string>>
): Record<string, string> | undefined {
    if (!preservedEnv || invocation.preserveEnv === 'none') {
        return undefined;
    }
    const allowed = Array.isArray(invocation.preserveEnv) ? new Set(invocation.preserveEnv) : undefined;
    const result: Record<string, string> = {};
    let count = 0;
    for (const [key, value] of Object.entries(preservedEnv)) {
        if (count >= MAX_PRESERVED_ENV_ENTRIES) break;
        if (!SUDO_ENV_NAME_RE.test(key) || isRestrictedSudoEnvName(key)) continue;
        if (allowed && !allowed.has(key)) continue;
        result[key] = value;
        count++;
    }
    return count > 0 ? result : undefined;
}

function sanitizedSudoEnv(extra?: Record<string, string>): Record<string, string> {
    const env = inheritedEnv(process.env);
    delete env.SUDO_ASKPASS;
    delete env.CLOWDY_CLI;
    delete env.CLOWDY_CLI_URL;
    delete env.CLOWDY_CLI_AUTH;
    delete env.CLOWDY_SUDO_URL;
    delete env.CLOWDY_SUDO_AUTH;
    delete env.CLOWDY_REAL_SUDO;
    return extra ? { ...env, ...extra } : env;
}

async function safeStdinWrite(stdin: FileSink, chunk: Uint8Array): Promise<boolean> {
    try {
        await stdin.write(chunk);
        await stdin.flush();
        return true;
    } catch {
        return false;
    }
}

async function safeStdinEnd(stdin: FileSink): Promise<void> {
    try {
        await stdin.end();
    } catch {
        // Ignore EPIPE / already closed.
    }
}

async function pumpStream(
    stream: ReadableStream<Uint8Array> | number | null | undefined,
    onChunk: (chunk: Uint8Array) => void | Promise<void>
): Promise<void> {
    if (!stream || typeof stream === 'number') return;
    const reader = stream.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                await onChunk(value);
            }
        }
    } finally {
        reader.releaseLock();
    }
}

/** Longest suffix of `buf` (strictly shorter than `needle`) that matches a prefix of `needle`. */
function matchingPrefixSuffixLength(buf: Uint8Array, needle: Uint8Array): number {
    const maxLen = Math.min(buf.byteLength, needle.byteLength - 1);
    for (let len = maxLen; len > 0; len--) {
        let match = true;
        const start = buf.byteLength - len;
        for (let i = 0; i < len; i++) {
            if (buf[start + i] !== needle[i]) {
                match = false;
                break;
            }
        }
        if (match) return len;
    }
    return 0;
}

/**
 * Byte-level stderr filter that detects a random `sudo -p <marker>` prompt across arbitrary chunk boundaries,
 * strips BOTH GNU/macOS `<marker>` and `sudo-rs` `[sudo: <marker>] Password: ` (plus any single `\r?\n` emitted
 * immediately after reading the password), and invokes `onMarker` once when the prompt arrives.
 */
export class PromptMarkerFilter {
    readonly #wrappedMarker: Buffer;
    #state: 'watching' | 'after_sudo_rs_suffix' | 'after_marker_newline' | 'passthrough' = 'watching';
    #tail: Buffer = Buffer.alloc(0);

    constructor(
        private readonly marker: Buffer,
        private readonly onMarker: () => void,
        private readonly emit: (chunk: Uint8Array) => void | Promise<void>
    ) {
        this.#wrappedMarker = Buffer.concat([SUDO_RS_PREFIX, marker]);
    }

    async push(chunk: Uint8Array): Promise<void> {
        if (chunk.byteLength === 0) return;
        if (this.#state === 'passthrough') {
            await this.emit(chunk);
            return;
        }

        let buf = this.#tail.byteLength > 0 ? Buffer.concat([this.#tail, chunk]) : Buffer.from(chunk);
        this.#tail = Buffer.alloc(0);

        if (this.#state === 'watching') {
            const idx = buf.indexOf(this.marker);
            if (idx >= 0) {
                const hasSudoRsPrefix =
                    idx >= SUDO_RS_PREFIX.byteLength &&
                    buf.subarray(idx - SUDO_RS_PREFIX.byteLength, idx).equals(SUDO_RS_PREFIX);
                const cutStart = hasSudoRsPrefix ? idx - SUDO_RS_PREFIX.byteLength : idx;
                if (cutStart > 0) {
                    await this.emit(buf.subarray(0, cutStart));
                }
                this.#state = hasSudoRsPrefix ? 'after_sudo_rs_suffix' : 'after_marker_newline';
                this.onMarker();
                buf = buf.subarray(idx + this.marker.byteLength);
                if (buf.byteLength === 0) return;
            } else {
                const hold = Math.max(
                    matchingPrefixSuffixLength(buf, this.marker),
                    matchingPrefixSuffixLength(buf, this.#wrappedMarker)
                );
                if (hold < buf.byteLength) {
                    await this.emit(buf.subarray(0, buf.byteLength - hold));
                }
                if (hold > 0) {
                    this.#tail = Buffer.from(buf.subarray(buf.byteLength - hold));
                }
                return;
            }
        }

        if (this.#state === 'after_sudo_rs_suffix') {
            if (buf.byteLength < SUDO_RS_SUFFIX.byteLength) {
                // Hold while `buf` could still match `] Password: ` or `] Password:` + newline.
                if (SUDO_RS_SUFFIX.subarray(0, buf.byteLength).equals(buf)) {
                    this.#tail = Buffer.from(buf);
                    return;
                }
                if (
                    buf.byteLength >= SUDO_RS_SUFFIX_NO_SPACE.byteLength &&
                    buf.subarray(0, SUDO_RS_SUFFIX_NO_SPACE.byteLength).equals(SUDO_RS_SUFFIX_NO_SPACE) &&
                    (buf[SUDO_RS_SUFFIX_NO_SPACE.byteLength] === 0x0a ||
                        buf[SUDO_RS_SUFFIX_NO_SPACE.byteLength] === 0x0d)
                ) {
                    buf = buf.subarray(SUDO_RS_SUFFIX_NO_SPACE.byteLength);
                    this.#state = 'after_marker_newline';
                } else {
                    // GNU/macOS sudo prints only the bare marker without a trailing blank line.
                    this.#state = 'passthrough';
                }
            } else if (buf.subarray(0, SUDO_RS_SUFFIX.byteLength).equals(SUDO_RS_SUFFIX)) {
                buf = buf.subarray(SUDO_RS_SUFFIX.byteLength);
                this.#state = 'after_marker_newline';
                if (buf.byteLength === 0) return;
            } else if (
                buf.subarray(0, SUDO_RS_SUFFIX_NO_SPACE.byteLength).equals(SUDO_RS_SUFFIX_NO_SPACE) &&
                (buf[SUDO_RS_SUFFIX_NO_SPACE.byteLength] === 0x0a || buf[SUDO_RS_SUFFIX_NO_SPACE.byteLength] === 0x0d)
            ) {
                buf = buf.subarray(SUDO_RS_SUFFIX_NO_SPACE.byteLength);
                this.#state = 'after_marker_newline';
            } else {
                // GNU/macOS sudo prints only the bare marker; preserve any leading blank line of command stderr.
                this.#state = 'passthrough';
            }
        }

        if (this.#state === 'after_marker_newline') {
            if (buf.byteLength === 0) return;
            if (buf[0] === 0x0a) {
                buf = buf.subarray(1);
                this.#state = 'passthrough';
            } else if (buf[0] === 0x0d) {
                if (buf.byteLength === 1) {
                    this.#tail = Buffer.from(buf);
                    return;
                }
                if (buf[1] === 0x0a) {
                    buf = buf.subarray(2);
                }
                this.#state = 'passthrough';
            } else {
                this.#state = 'passthrough';
            }
        }

        if (buf.byteLength > 0) {
            await this.emit(buf);
        }
    }

    async flush(): Promise<void> {
        if (this.#tail.byteLength === 0) return;
        const remaining = this.#tail;
        this.#tail = Buffer.alloc(0);
        // On EOF while awaiting the trailing suffix, drop exact `] Password:` / `] Password: ` leftovers.
        if (
            this.#state === 'after_sudo_rs_suffix' &&
            (remaining.equals(SUDO_RS_SUFFIX) || remaining.equals(SUDO_RS_SUFFIX_NO_SPACE))
        ) {
            return;
        }
        await this.emit(remaining);
    }
}

async function resetSudoTimestamp(binary: string): Promise<void> {
    try {
        const proc = Bun.spawn([binary, '-k'], {
            cwd: tmpdir(),
            env: sanitizedSudoEnv({ LC_ALL: 'C' }),
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
        });
        const timer = setTimeout(() => {
            try {
                proc.kill('SIGKILL');
            } catch {
                // Ignore if already exited.
            }
        }, RESET_TICKET_TIMEOUT_MS);
        timer.unref?.();
        try {
            await proc.exited;
        } finally {
            clearTimeout(timer);
        }
    } catch {
        // Best-effort timestamp invalidation.
    }
}

/**
 * Validates `password` via `LC_ALL=C <binary> -k -S -p <marker> -v`, writing the password ONLY when `<marker>` arrives
 * on stderr (with NO 250 ms cutoff, bounded only by `timeoutMs`), and reports whether `sudo` actually prompted (`prompted`).
 */
async function validatePasswordWithSudo(
    binary: string,
    password: string,
    timeoutMs: number,
    entrySignal: AbortSignal
): Promise<SudoValidationResult> {
    if (entrySignal.aborted) {
        return { status: 'invalid_password' };
    }

    const marker = `__CLOWDY_SUDO_PROMPT_${randomBytes(16).toString('hex')}__`;
    const markerBytes = Buffer.from(marker, 'utf8');

    let timedOut = false;
    let prompted = false;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
    }, timeoutMs);
    timer.unref?.();

    const combined = AbortSignal.any([entrySignal, timeoutController.signal]);
    const proc = Bun.spawn([binary, '-k', '-S', '-p', marker, '-v'], {
        cwd: tmpdir(),
        env: sanitizedSudoEnv({ LC_ALL: 'C' }),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
    });

    const onAbort = () => {
        try {
            proc.kill('SIGTERM');
        } catch {
            // Ignore.
        }
        const killTimer = setTimeout(() => {
            try {
                proc.kill('SIGKILL');
            } catch {
                // Ignore.
            }
        }, 500);
        killTimer.unref?.();
    };
    combined.addEventListener('abort', onAbort, { once: true });

    const stderrChunks: Uint8Array[] = [];
    let stderrBytes = 0;
    const stderrFilter = new PromptMarkerFilter(
        markerBytes,
        () => {
            prompted = true;
            void safeStdinWrite(proc.stdin, Buffer.from(`${password}\n`, 'utf8')).then(() => safeStdinEnd(proc.stdin));
        },
        chunk => {
            if (stderrBytes >= 64 * 1024) return;
            const take = Math.min(chunk.byteLength, 64 * 1024 - stderrBytes);
            stderrChunks.push(
                take === chunk.byteLength ? new Uint8Array(chunk) : new Uint8Array(chunk.subarray(0, take))
            );
            stderrBytes += take;
        }
    );

    try {
        const [exitCode] = await Promise.all([
            proc.exited,
            pumpStream(proc.stdout, () => {}),
            pumpStream(proc.stderr, chunk => stderrFilter.push(chunk)).then(() => stderrFilter.flush()),
        ]);

        const stderr = new TextDecoder().decode(Buffer.concat(stderrChunks));
        if (timedOut) {
            return { status: 'timeout' };
        }
        if (exitCode === 0) {
            return { status: 'ok', prompted };
        }
        if (NOT_ALLOWED_PATTERN.test(stderr)) {
            return { status: 'not_allowed' };
        }
        return { status: 'invalid_password' };
    } finally {
        clearTimeout(timer);
        combined.removeEventListener('abort', onAbort);
        await safeStdinEnd(proc.stdin);
        await resetSudoTimestamp(binary);
    }
}

/**
 * Executes `<binary> -k -S -p <marker> ...` with NO 250 ms timer:
 * - When `prompted === true`, waits for `<marker>` on stderr (bounded only by child exit/stdout/abort), then writes
 *   `${password}\n` and opens caller stdin.
 * - When `prompted === false` (PAM/Touch ID authenticated without prompting), NEVER writes the password and opens
 *   caller stdin immediately.
 */
async function spawnSudoStreaming(
    binary: string,
    invocation: SudoInvocation,
    password: string,
    prompted: boolean,
    stream: SudoIoStream,
    preservedEnv?: Record<string, string>,
    signal?: AbortSignal
): Promise<number> {
    if (signal?.aborted) {
        return 130;
    }

    const marker = `__CLOWDY_SUDO_PROMPT_${randomBytes(16).toString('hex')}__`;
    const markerBytes = Buffer.from(marker, 'utf8');

    const proc = Bun.spawn(
        [
            binary,
            '-k',
            '-S',
            '-p',
            marker,
            ...invocation.sudoFlags,
            ...invocation.envAssignments,
            '--',
            ...invocation.commandArgs,
        ],
        {
            cwd: invocation.cwd,
            env: sanitizedSudoEnv(preservedEnv),
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
        }
    );

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let aborted = false;
    let readyFired = false;
    let detachStdin: (() => void) | undefined;
    let passwordWrite: Promise<unknown> = Promise.resolve();

    const openCallerStdin = () => {
        if (readyFired) return;
        readyFired = true;
        const sink: SudoStdinSink = {
            write(chunk) {
                return passwordWrite.then(() => safeStdinWrite(proc.stdin, chunk)).then(() => undefined);
            },
            end() {
                return passwordWrite.then(() => safeStdinEnd(proc.stdin));
            },
        };
        detachStdin = stream.attachStdin?.(sink);
        stream.onReady();
        if (!stream.attachStdin) {
            void sink.end();
        }
    };

    const onAbort = () => {
        aborted = true;
        try {
            proc.kill('SIGTERM');
        } catch {
            // Setuid sudo may reject signals or have already exited.
        }
        killTimer = setTimeout(() => {
            try {
                proc.kill('SIGKILL');
            } catch {
                // Ignore if already exited.
            }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    let unexpectedPrompt = false;
    let promptFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const clearPromptFallback = () => {
        if (promptFallbackTimer) {
            clearTimeout(promptFallbackTimer);
            promptFallbackTimer = undefined;
        }
    };

    const stderrFilter = new PromptMarkerFilter(
        markerBytes,
        () => {
            clearPromptFallback();
            if (!readyFired && prompted) {
                passwordWrite = safeStdinWrite(proc.stdin, Buffer.from(`${password}\n`, 'utf8'));
                openCallerStdin();
            } else if (!prompted) {
                // Login method changed between `-v` and execution (for example Touch ID missed): abort cleanly so stdin is not read as a password.
                unexpectedPrompt = true;
                onAbort();
            }
        },
        chunk => stream.onStderr(chunk)
    );

    // If PAM/Touch ID authenticated `-v` without prompting, never write the password and open caller stdin immediately.
    if (!prompted) {
        openCallerStdin();
    } else {
        // Safety fallback if Touch ID / PAM succeeds on execution without emitting the prompt marker.
        promptFallbackTimer = setTimeout(() => {
            promptFallbackTimer = undefined;
            openCallerStdin();
        }, 60_000);
        promptFallbackTimer.unref?.();
    }

    try {
        const [exitCode] = await Promise.all([
            proc.exited,
            pumpStream(proc.stdout, async chunk => {
                // Stdout arrived without a prompt marker -> command already running, never write password.
                clearPromptFallback();
                openCallerStdin();
                await stream.onStdout(chunk);
            }),
            pumpStream(proc.stderr, chunk => stderrFilter.push(chunk)).then(() => stderrFilter.flush()),
        ]);

        if (unexpectedPrompt) {
            await stream.onStderr(Buffer.from('sudo: authentication required unexpectedly; please retry\n', 'utf8'));
            return 1;
        }
        return aborted ? 130 : exitCode;
    } finally {
        clearPromptFallback();
        detachStdin?.();
        await passwordWrite;
        await safeStdinEnd(proc.stdin);
        signal?.removeEventListener('abort', onAbort);
        if (killTimer) clearTimeout(killTimer);
        await resetSudoTimestamp(binary);
    }
}

async function waitForSignalSet(waiters: Set<() => void>, signal: AbortSignal): Promise<void> {
    await new Promise<void>(resolve => {
        const onWake = () => {
            waiters.delete(onWake);
            signal.removeEventListener('abort', onWake);
            resolve();
        };
        waiters.add(onWake);
        signal.addEventListener('abort', onWake, { once: true });
    });
}

async function waitForWsDrain(
    ws: ServerWebSocket<SudoSocketData>,
    signal: AbortSignal,
    targetBytes: number
): Promise<boolean> {
    while (!ws.data.closed && !signal.aborted && ws.getBufferedAmount() > targetBytes) {
        await waitForSignalSet(ws.data.drainWaiters, signal);
    }
    return !ws.data.closed && !signal.aborted;
}

async function waitForOutCredit(ws: ServerWebSocket<SudoSocketData>, signal: AbortSignal): Promise<boolean> {
    if (ws.data.outInFlightBytes >= SUDO_FLOW_WINDOW_BYTES) {
        while (!ws.data.closed && !signal.aborted && ws.data.outInFlightBytes >= SUDO_FLOW_RESUME_BYTES) {
            await waitForSignalSet(ws.data.outCreditWaiters, signal);
        }
    }
    return waitForWsDrain(ws, signal, WS_BACKPRESSURE_HIGH_WATER);
}

async function sendBinaryChunks(
    ws: ServerWebSocket<SudoSocketData>,
    channel: number,
    chunk: Uint8Array,
    signal: AbortSignal
): Promise<void> {
    if (chunk.byteLength === 0 || ws.data.closed || signal.aborted) return;
    for (let offset = 0; offset < chunk.byteLength; offset += WS_CHUNK_BYTES) {
        if (!(await waitForOutCredit(ws, signal))) return;
        const slice = chunk.subarray(offset, Math.min(offset + WS_CHUNK_BYTES, chunk.byteLength));
        const frame = new Uint8Array(1 + slice.byteLength);
        frame[0] = channel;
        frame.set(slice, 1);
        let sent: number;
        try {
            sent = ws.send(frame);
        } catch {
            ws.data.closed = true;
            ws.data.controller.abort();
            return;
        }
        if (sent === 0) {
            ws.data.closed = true;
            ws.data.controller.abort();
            return;
        }
        ws.data.outInFlightBytes += slice.byteLength;
        if (sent < 0 || ws.getBufferedAmount() > WS_BACKPRESSURE_HIGH_WATER) {
            if (!(await waitForWsDrain(ws, signal, WS_BACKPRESSURE_HIGH_WATER))) return;
        }
    }
}

function sendJson(ws: ServerWebSocket<SudoSocketData>, message: Record<string, unknown>): void {
    if (ws.data.closed) return;
    try {
        const sent = ws.send(JSON.stringify(message));
        if (sent === 0) {
            ws.data.closed = true;
            ws.data.controller.abort();
        }
    } catch {
        ws.data.closed = true;
        ws.data.controller.abort();
    }
}

/**
 * Coordinates interactive `sudo` elevation requests from agent shells and installer operations.
 * Passwords stay exclusively in daemon RAM, are verified via `LC_ALL=C sudo -k -S -p <marker> -v` before ever being cached,
 * and are written to `sudo -k -S -p <marker>`'s private stdin pipe ONLY when `<marker>` arrives on stderr.
 */
export class SudoService {
    readonly #dataDir: string;
    readonly #announce: () => void;
    readonly #now: () => number;
    readonly #requestTimeoutMs: number;
    readonly #sessionTtlMs: number;
    readonly #validateTimeoutMs: number;
    readonly #sudoPathOverride?: string;
    readonly #localUser: string;
    readonly #validatePasswordHook?: (password: string, signal: AbortSignal) => Promise<boolean | SudoValidationResult>;
    readonly #runSudoHook?: (
        invocation: SudoInvocation,
        password: string,
        signal?: AbortSignal,
        stream?: SudoIoStream,
        preservedEnv?: Record<string, string>
    ) => Promise<SudoExecResult | number>;

    readonly #pending = new Map<string, PendingEntry>();
    readonly #cache = new Map<string, CachedPassword>();
    readonly #scopes = new Map<string, RegisteredScope>();
    #server?: Server<SudoSocketData>;
    #stopped = false;

    constructor(options: SudoServiceOptions) {
        this.#dataDir = options.dataDir;
        this.#announce = options.announce;
        this.#now = options.now ?? Date.now;
        this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
        this.#validateTimeoutMs = options.validateTimeoutMs ?? DEFAULT_VALIDATE_TIMEOUT_MS;
        this.#sudoPathOverride = options.sudoPath;
        this.#localUser = options.localUser ?? defaultLocalUser();
        this.#validatePasswordHook = options.validatePassword;
        this.#runSudoHook = options.runSudo;
    }

    /** Port of the private loopback WebSocket carry server when active; excluded from Cloud tunnels. */
    get port(): number | undefined {
        return this.#server?.port;
    }

    /** Whether `scopeKey` currently has an active cached password entry in RAM (for tests/diagnostics; never exposes passwords). */
    hasCachedScope(scopeKey: string): boolean {
        return this.#cache.has(scopeKey);
    }

    /** Snapshot of pending sudo approval requests for `GET /v1/sudo/requests`. Never carries passwords. */
    listRequests(): SudoApprovalRequest[] {
        return [...this.#pending.values()].map(entry => ({ ...entry.request }));
    }

    /**
     * Registers a scoped loopback WebSocket credential for an agent run or installer operation.
     * Installer scopes (`origin.kind === 'install'`) are restricted to `remember: ['once']`.
     * Disposing the scope revokes its credential and clears any cached password for `scopeKey`.
     */
    registerScope(
        scopeKey: string,
        origin: SudoOrigin,
        signal: AbortSignal,
        options: SudoScopeOptions = {}
    ): SudoScopeAccess {
        const server = this.#listener();
        const auth = randomBytes(32).toString('hex');
        const controller = new AbortController();
        const combined = AbortSignal.any([signal, controller.signal]);
        this.#scopes.set(auth, {
            scopeKey,
            origin,
            remember: defaultRememberFor(origin, options.remember),
            signal: combined,
            controller,
            waitForDecision: options.waitForDecision,
        });
        let disposed = false;

        return {
            url: `ws://127.0.0.1:${server.port}/sudo-exec`,
            auth,
            dispose: () => {
                if (disposed) return;
                disposed = true;
                this.#scopes.delete(auth);
                controller.abort();
                this.forgetScope(scopeKey);
            },
        };
    }

    /**
     * Submits the user's decision for a pending sudo request.
     * When `allow: true`, enforces allowed `remember` modes and validates the password via `LC_ALL=C sudo -k -S -p <marker> -v`
     * BEFORE caching or closing the request.
     */
    async answer(id: string, answer: SudoApprovalAnswer): Promise<{ ok: true }> {
        const entry = this.#pending.get(id);
        if (!entry) {
            throw notFound('Sudo request', id);
        }
        if (entry.answering) {
            throw conflict('This sudo request is already being verified');
        }

        if (!answer.allow) {
            this.#settlePending(id, { kind: 'denied' });
            return { ok: true };
        }

        if (!entry.request.remember.includes(answer.remember)) {
            throw invalid('Remembering the password for the session is not allowed for this request');
        }

        entry.answering = true;
        let validation: SudoValidationResult;
        try {
            validation = await this.#validatePassword(answer.password, entry.signal);
        } catch (error) {
            entry.answering = false;
            if (this.#stopped || entry.signal.aborted) {
                this.#settlePending(id, { kind: 'cancelled' });
            } else if (entry.expiredWhileAnswering || this.#now() >= entry.request.expiresAt) {
                this.#settlePending(id, { kind: 'expired' });
            }
            throw error;
        }
        entry.answering = false;

        if (this.#stopped || !this.#pending.has(id) || entry.signal.aborted) {
            this.#settlePending(id, { kind: 'cancelled' });
            throw conflict('This sudo request is no longer pending');
        }

        if (entry.expiredWhileAnswering || this.#now() >= entry.request.expiresAt) {
            this.#settlePending(id, { kind: 'expired' });
            throw conflict('This sudo request has expired');
        }

        if (validation.status === 'timeout') {
            throw unavailable('Timed out verifying sudo password');
        }

        if (validation.status === 'not_allowed') {
            this.#settlePending(id, { kind: 'not_allowed' });
            throw forbidden('This account is not allowed to run sudo');
        }

        if (validation.status !== 'ok') {
            throw forbidden('Incorrect password', { reason: SUDO_INVALID_PASSWORD_REASON });
        }

        if (answer.remember === 'session' && entry.request.remember.includes('session')) {
            this.#setCache(entry.scopeKey, answer.password);
        }

        this.#settlePending(id, {
            kind: 'approved',
            password: answer.password,
            prompted: validation.prompted ?? true,
        });
        return { ok: true };
    }

    /**
     * Buffered convenience wrapper around `carryStream()` for unit tests and direct callers.
     */
    async carry(input: SudoCarryInput): Promise<SudoCarryResult> {
        const stdoutChunks: Uint8Array[] = [];
        const stderrChunks: Uint8Array[] = [];
        const outcome = await this.carryStream(input, {
            onReady() {},
            onStdout(chunk) {
                stdoutChunks.push(chunk);
            },
            onStderr(chunk) {
                stderrChunks.push(chunk);
            },
        });
        if (!outcome.carried) return { carried: false };
        return {
            carried: true,
            exitCode: outcome.exitCode,
            stdout: new TextDecoder().decode(Buffer.concat(stdoutChunks)),
            stderr: new TextDecoder().decode(Buffer.concat(stderrChunks)),
        };
    }

    /**
     * Streaming execution core used by the WebSocket `/sudo-exec` endpoint and `carry()`.
     * Returns `{ carried: false }` when the invocation should execute native `sudo` directly.
     */
    async carryStream(
        input: SudoCarryInput,
        stream: SudoIoStream
    ): Promise<{ carried: false } | { carried: true; exitCode: number }> {
        if (this.#stopped) {
            await stream.onStderr(Buffer.from('sudo: daemon is stopping\n', 'utf8'));
            return { carried: true, exitCode: 1 };
        }

        const invocation = parseSudoInvocation(input.args, input.cwd);
        if (!invocation) {
            return { carried: false };
        }

        assertValidCwd(invocation.cwd);

        if (input.signal?.aborted) {
            await stream.onStderr(Buffer.from('sudo: cancelled\n', 'utf8'));
            return { carried: true, exitCode: 130 };
        }

        const preservedEnv = filterPreservedEnv(invocation, input.preservedEnv);

        // Fast path: if a cached password exists in RAM, pre-validate it BEFORE spawning the command
        // and BEFORE pumping any caller stdin, so stale passwords never consume or truncate piped stdin.
        const cached = this.#cache.get(input.scopeKey);
        if (cached) {
            if (cached.expiresAt > this.#now()) {
                const cachedPassword = cached.password;
                const precheckSignal = input.signal
                    ? AbortSignal.any([input.signal, AbortSignal.timeout(this.#validateTimeoutMs)])
                    : AbortSignal.timeout(this.#validateTimeoutMs);
                const precheck = await this.#validatePassword(cachedPassword, precheckSignal).catch(() => ({
                    status: 'timeout' as const,
                }));

                if (precheck.status === 'ok') {
                    const exitCode = await this.#executeSudo(
                        invocation,
                        cachedPassword,
                        precheck.prompted ?? true,
                        stream,
                        preservedEnv,
                        input.signal
                    );
                    if (exitCode === 0 && this.#cache.get(input.scopeKey) === cached) {
                        this.#setCache(input.scopeKey, cachedPassword);
                    }
                    return { carried: true, exitCode };
                }

                if (this.#cache.get(input.scopeKey) === cached) {
                    this.#deleteCache(input.scopeKey);
                }

                if (precheck.status === 'not_allowed') {
                    await stream.onStderr(Buffer.from('sudo: this account is not allowed to run sudo\n', 'utf8'));
                    return { carried: true, exitCode: 1 };
                }
                // Stale cached password (or timeout): fall through cleanly to interactive approval BEFORE reading stdin.
            } else {
                this.#deleteCache(input.scopeKey);
            }
        }

        // Interactive approval path.
        if (input.signal?.aborted || this.#stopped) {
            await stream.onStderr(Buffer.from('sudo: cancelled\n', 'utf8'));
            return { carried: true, exitCode: 130 };
        }

        const id = newId('sdo');
        const createdAt = this.#now();
        const expiresAt = createdAt + this.#requestTimeoutMs;
        const remember = defaultRememberFor(input.origin, input.remember);
        const request: SudoApprovalRequest = {
            id,
            command: invocation.displayCommand,
            cwd: invocation.cwd,
            user: this.#localUser,
            targetUser: invocation.targetUser,
            origin: input.origin,
            remember,
            createdAt,
            expiresAt,
        };

        const { promise, resolve } = Promise.withResolvers<PendingDecision>();
        const controller = new AbortController();
        const combinedSignal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;

        const onAbort = () => {
            this.#settlePending(id, { kind: 'cancelled' });
        };
        input.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            const current = this.#pending.get(id);
            if (!current) return;
            if (current.answering) {
                current.expiredWhileAnswering = true;
                return;
            }
            this.#settlePending(id, { kind: 'expired' });
        }, this.#requestTimeoutMs);
        timer.unref?.();

        this.#pending.set(id, {
            request,
            scopeKey: input.scopeKey,
            answering: false,
            expiredWhileAnswering: false,
            controller,
            signal: combinedSignal,
            timer,
            resolve,
            cleanup: () => {
                clearTimeout(timer);
                input.signal?.removeEventListener('abort', onAbort);
            },
        });
        this.#safeAnnounce();

        const decision = input.waitForDecision ? await input.waitForDecision(() => promise) : await promise;

        if (decision.kind === 'denied') {
            await stream.onStderr(Buffer.from('sudo: permission denied by user\n', 'utf8'));
            return { carried: true, exitCode: 1 };
        }
        if (decision.kind === 'not_allowed') {
            await stream.onStderr(Buffer.from('sudo: this account is not allowed to run sudo\n', 'utf8'));
            return { carried: true, exitCode: 1 };
        }
        if (decision.kind === 'expired') {
            await stream.onStderr(Buffer.from('sudo: approval timed out\n', 'utf8'));
            return { carried: true, exitCode: 1 };
        }
        if (decision.kind === 'cancelled') {
            await stream.onStderr(Buffer.from('sudo: cancelled\n', 'utf8'));
            return { carried: true, exitCode: 130 };
        }

        // Re-validate cwd right before spawning in case it was removed while awaiting approval.
        assertValidCwd(invocation.cwd);

        const exitCode = await this.#executeSudo(
            invocation,
            decision.password,
            decision.prompted,
            stream,
            preservedEnv,
            input.signal
        );
        return { carried: true, exitCode };
    }

    /** Clears cached passwords and cancels any pending requests belonging to `scopeKey`. */
    forgetScope(scopeKey: string): void {
        this.#deleteCache(scopeKey);
        const matchingIds: string[] = [];
        for (const [id, entry] of this.#pending) {
            if (entry.scopeKey === scopeKey) matchingIds.push(id);
        }
        let changed = false;
        for (const id of matchingIds) {
            const entry = this.#pending.get(id);
            if (!entry) continue;
            this.#pending.delete(id);
            entry.cleanup();
            entry.controller.abort();
            entry.resolve({ kind: 'cancelled' });
            changed = true;
        }
        if (changed) this.#safeAnnounce();
    }

    /** Cancels pending requests, wipes RAM password cache and timers, and stops the loopback server. */
    stop(): void {
        if (this.#stopped) return;
        this.#stopped = true;

        for (const entry of this.#cache.values()) {
            clearTimeout(entry.timer);
        }
        this.#cache.clear();

        const hadPending = this.#pending.size > 0;
        for (const entry of this.#pending.values()) {
            entry.cleanup();
            entry.controller.abort();
            entry.resolve({ kind: 'cancelled' });
        }
        this.#pending.clear();

        for (const scope of this.#scopes.values()) {
            scope.controller.abort();
        }
        this.#scopes.clear();

        void this.#server?.stop(true);
        this.#server = undefined;

        if (hadPending) {
            this.#safeAnnounce();
        }
    }

    #setCache(scopeKey: string, password: string): void {
        this.#deleteCache(scopeKey);
        const timer = setTimeout(() => {
            if (this.#cache.get(scopeKey)?.timer === timer) {
                this.#cache.delete(scopeKey);
            }
        }, this.#sessionTtlMs);
        timer.unref?.();
        this.#cache.set(scopeKey, {
            password,
            expiresAt: this.#now() + this.#sessionTtlMs,
            timer,
        });
    }

    #deleteCache(scopeKey: string): void {
        const existing = this.#cache.get(scopeKey);
        if (!existing) return;
        clearTimeout(existing.timer);
        this.#cache.delete(scopeKey);
    }

    #settlePending(id: string, decision: PendingDecision): void {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        entry.cleanup();
        if (decision.kind !== 'approved') {
            entry.controller.abort();
        }
        this.#safeAnnounce();
        entry.resolve(decision);
    }

    #safeAnnounce(): void {
        try {
            this.#announce();
        } catch {
            // Store may already be closing during daemon shutdown.
        }
    }

    #realSudo(): string {
        const binary = this.#sudoPathOverride ?? findRealSudo(this.#dataDir);
        if (!binary) {
            throw unavailable('sudo is not available on this device');
        }
        return binary;
    }

    async #validatePassword(password: string, entrySignal: AbortSignal): Promise<SudoValidationResult> {
        if (this.#validatePasswordHook) {
            const raw = await this.#validatePasswordHook(password, entrySignal);
            if (typeof raw === 'boolean') {
                return raw ? { status: 'ok', prompted: true } : { status: 'invalid_password' };
            }
            return raw;
        }
        const binary = this.#realSudo();
        return validatePasswordWithSudo(binary, password, this.#validateTimeoutMs, entrySignal);
    }

    async #executeSudo(
        invocation: SudoInvocation,
        password: string,
        prompted: boolean,
        stream: SudoIoStream,
        preservedEnv?: Record<string, string>,
        signal?: AbortSignal
    ): Promise<number> {
        if (this.#runSudoHook) {
            const raw = await this.#runSudoHook(invocation, password, signal, stream, preservedEnv);
            if (typeof raw === 'number') {
                return raw;
            }
            stream.onReady();
            if (raw.stdout.length > 0) await stream.onStdout(Buffer.from(raw.stdout, 'utf8'));
            if (raw.stderr.length > 0) await stream.onStderr(Buffer.from(raw.stderr, 'utf8'));
            return raw.exitCode;
        }
        const binary = this.#realSudo();
        return spawnSudoStreaming(binary, invocation, password, prompted, stream, preservedEnv, signal);
    }

    #listener(): Server<SudoSocketData> {
        this.#server ??= Bun.serve<SudoSocketData>({
            hostname: '127.0.0.1',
            port: 0,
            idleTimeout: 0,
            fetch: (request, server) => this.#handleUpgrade(request, server),
            websocket: {
                idleTimeout: 120,
                sendPings: true,
                maxPayloadLength: 16 * 1024 * 1024,
                open: () => {},
                message: (ws, message) => this.#handleWsMessage(ws, message),
                drain: ws => {
                    for (const wake of [...ws.data.drainWaiters]) {
                        wake();
                    }
                },
                close: ws => {
                    ws.data.closed = true;
                    ws.data.controller.abort();
                    for (const wake of [...ws.data.drainWaiters]) {
                        wake();
                    }
                    for (const wake of [...ws.data.outCreditWaiters]) {
                        wake();
                    }
                    const sink = ws.data.stdinSink;
                    ws.data.stdinSink = undefined;
                    if (sink) {
                        ws.data.stdinWriteChain = ws.data.stdinWriteChain.then(() => sink.end());
                    }
                },
            },
        });
        return this.#server;
    }

    #handleUpgrade(request: Request, server: Server<SudoSocketData>): Response | undefined {
        const { pathname } = new URL(request.url);
        if (request.method !== 'GET' || pathname !== '/sudo-exec') {
            return new Response('not found', { status: 404 });
        }
        const auth = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
        const scope = auth ? this.#scopes.get(auth) : undefined;
        if (!scope || scope.signal.aborted) {
            return new Response('unauthorized', { status: 401 });
        }
        const upgraded = server.upgrade(request, {
            data: {
                scope,
                started: false,
                closed: false,
                controller: new AbortController(),
                drainWaiters: new Set(),
                outInFlightBytes: 0,
                outCreditWaiters: new Set(),
                stdinQueue: [],
                stdinEnded: false,
                stdinWriteChain: Promise.resolve(),
                queuedInChunks: 0,
                pendingInAckBytes: 0,
            },
        });
        return upgraded ? undefined : new Response('upgrade failed', { status: 400 });
    }

    #enqueueStdinChunk(ws: ServerWebSocket<SudoSocketData>, chunk: Uint8Array): void {
        const sink = ws.data.stdinSink;
        if (!sink) {
            if (chunk.byteLength > 0) {
                ws.data.stdinQueue.push(new Uint8Array(chunk));
            }
            return;
        }
        const bytes = chunk.byteLength;
        ws.data.queuedInChunks++;
        ws.data.stdinWriteChain = ws.data.stdinWriteChain
            .then(() => sink.write(chunk))
            .then(() => {
                ws.data.queuedInChunks--;
                ws.data.pendingInAckBytes += bytes;
                if (
                    !ws.data.closed &&
                    (ws.data.pendingInAckBytes >= SUDO_FLOW_ACK_BATCH_BYTES || ws.data.queuedInChunks === 0)
                ) {
                    const ack = ws.data.pendingInAckBytes;
                    ws.data.pendingInAckBytes = 0;
                    sendJson(ws, { type: 'in-ack', bytes: ack });
                }
            })
            .catch(() => {
                ws.data.queuedInChunks = Math.max(0, ws.data.queuedInChunks - 1);
            });
    }

    #handleWsMessage(ws: ServerWebSocket<SudoSocketData>, message: string | Buffer | Uint8Array): void {
        if (typeof message === 'string') {
            let raw: unknown;
            try {
                raw = JSON.parse(message);
            } catch {
                sendJson(ws, { type: 'error', message: 'Invalid sudo request message' });
                ws.close(1008, 'Invalid message');
                return;
            }
            const parsed = wsClientMessageSchema.safeParse(raw);
            if (!parsed.success) {
                sendJson(ws, { type: 'error', message: 'Invalid sudo request payload' });
                ws.close(1008, 'Invalid payload');
                return;
            }
            if (parsed.data.type === 'out-ack') {
                ws.data.outInFlightBytes = Math.max(0, ws.data.outInFlightBytes - parsed.data.bytes);
                if (ws.data.outInFlightBytes < SUDO_FLOW_RESUME_BYTES) {
                    for (const wake of [...ws.data.outCreditWaiters]) {
                        wake();
                    }
                }
                return;
            }
            if (parsed.data.type === 'stdin-end') {
                ws.data.stdinEnded = true;
                const sink = ws.data.stdinSink;
                if (sink) {
                    ws.data.stdinWriteChain = ws.data.stdinWriteChain.then(() => sink.end());
                }
                return;
            }
            if (ws.data.started) {
                return;
            }
            ws.data.started = true;
            void this.#runWsSession(ws, parsed.data.args, parsed.data.cwd, parsed.data.preservedEnv);
            return;
        }

        const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
        if (bytes.byteLength === 0) return;
        if (bytes[0] === SUDO_CHANNEL_STDIN) {
            this.#enqueueStdinChunk(ws, bytes.subarray(1));
        }
    }

    async #runWsSession(
        ws: ServerWebSocket<SudoSocketData>,
        args: readonly string[],
        cwd: string,
        preservedEnv?: Record<string, string>
    ): Promise<void> {
        const { scope, controller } = ws.data;
        const signal = AbortSignal.any([scope.signal, controller.signal]);

        try {
            const outcome = await this.carryStream(
                {
                    scopeKey: scope.scopeKey,
                    origin: scope.origin,
                    remember: scope.remember,
                    args,
                    cwd,
                    preservedEnv,
                    signal,
                    waitForDecision: scope.waitForDecision,
                },
                {
                    onReady: () => sendJson(ws, { type: 'ready' }),
                    onStdout: chunk => sendBinaryChunks(ws, SUDO_CHANNEL_STDOUT, chunk, signal),
                    onStderr: chunk => sendBinaryChunks(ws, SUDO_CHANNEL_STDERR, chunk, signal),
                    attachStdin: sink => {
                        ws.data.stdinSink = sink;
                        for (const queued of ws.data.stdinQueue.splice(0)) {
                            this.#enqueueStdinChunk(ws, queued);
                        }
                        if (ws.data.stdinEnded) {
                            ws.data.stdinWriteChain = ws.data.stdinWriteChain.then(() => sink.end());
                        }
                        return () => {
                            if (ws.data.stdinSink === sink) {
                                ws.data.stdinSink = undefined;
                            }
                        };
                    },
                }
            );

            // Flush all buffered binary stdout/stderr frames before sending the terminal control frame.
            await waitForWsDrain(ws, signal, 0);

            if (!outcome.carried) {
                sendJson(ws, { type: 'native' });
            } else {
                sendJson(ws, { type: 'exit', code: outcome.exitCode });
            }
            await waitForWsDrain(ws, signal, 0);
            ws.close(1000, 'done');
        } catch (error) {
            await waitForWsDrain(ws, signal, 0);
            sendJson(ws, { type: 'error', message: errorMessage(error) });
            ws.close(1000, 'error');
        }
    }
}
