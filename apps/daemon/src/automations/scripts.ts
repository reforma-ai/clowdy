import { spawn } from 'node:child_process';
import {
    closeSync,
    constants,
    createWriteStream,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_AUTOMATION_SCRIPT_MINUTES, isValidAutomationRunId, isValidAutomationStepId } from '@clowdy/protocol';

import {
    appendAutomationRunEvent,
    getStoredAutomationRun,
    updateAutomationRun,
    updateAutomationStep,
} from '../db/automationRuns';
import { setChatAutomation } from '../db/chats';
import { type Below, processesBelow, signalBelow } from '../engine/process';
import { errorMessage, invalid } from '../errors';
import { isBelow } from '../fs/paths';
import { inheritedEnv } from '../process/env';
import { killTree, processGroupAlive } from '../process/kill';
import { SECRET_NAMES } from '../providers/updater';
import { describeProcess, isAlive, isSameProcess, signalProcess } from '../runs/processes';
import {
    deliverAutomationMessageInTx,
    drainPendingReportsForChat,
    resumeInterruptedChatIfNeeded,
    unarchiveChatChain,
    waitForRootOrContinueStep,
} from './agent-steps';
import { runStepDisplayName, scriptFailurePrompt } from './prompts';

import type { AutomationRunId, AutomationScriptStep, AutomationTriggerData } from '@clowdy/protocol';
import type { RunProcess } from '../db/runs';
import type { LaneContext, LiveAutomationRun, StepRuntime } from './service';

export const SCRIPT_RESTART_INTERRUPTED_REASON = 'interrupted by a restart, it may have done a part of its work';

/** Maximum UTF-8 bytes kept in memory and persisted as `outputTail` on a step row. */
export const MAX_SCRIPT_OUTPUT_TAIL_BYTES = 8 * 1024;
/** Maximum bytes written to a single script log file on disk (4 MiB). */
const MAX_SCRIPT_LOG_FILE_BYTES = 4 * 1024 * 1024;
/** Calm polling interval after SIGKILL while confirming a process tree has ended. */
const DEFAULT_STOPPING_POLL_MS = 500;

/** Overridable OS process liveness checks (real OS checks by default; injectable for deterministic tests). */
export interface ScriptProcessLiveness {
    isAlive?: (pid: number) => boolean;
    isGroupAlive?: (pgid: number) => boolean;
    isSameProcess?: (ref: RunProcess) => boolean;
}

export interface ProcessStopOptions {
    /** Aborted only on daemon shutdown or explicit force-cancel; never on normal cancel/timeout. */
    signal?: AbortSignal;
    /** Calm poll interval in ms after SIGKILL (default 500 ms). */
    pollMs?: number;
    /** Optional OS liveness overrides (for tests). */
    liveness?: ScriptProcessLiveness;
    /** Called once SIGKILL has been sent and the process still appears alive. */
    onWaiting?: (pid: number) => void;
}

export interface ScriptContextPayload {
    runId: string;
    automation: string;
    step: string;
    subject: string;
    folder: string;
    trigger: AutomationTriggerData;
    results: Record<string, string>;
}

export interface SpawnedScriptHandle {
    kill: () => void;
    process?: RunProcess;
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
    /** Aborted only on daemon shutdown or explicit force-cancel to unwind a stuck post-SIGKILL wait. */
    forceStopSignal?: AbortSignal;
    /** Calm poll interval in ms after SIGKILL while waiting for a stubborn process to end. */
    stoppingPollMs?: number;
    /** Optional OS liveness overrides (for tests). */
    processLiveness?: ScriptProcessLiveness;
    /** Called if a cancelled/timed-out process still appears alive after SIGKILL. */
    onWaitingProcess?: (pid: number) => void;
    /** Optional environment override for tests; defaults to `process.env`. */
    daemonEnv?: Record<string, string | undefined>;
    onSpawn?: (handle: SpawnedScriptHandle) => void;
}

export interface RunScriptResult {
    exitCode: number | null;
    signal?: string;
    timedOut: boolean;
    cancelled: boolean;
    /** False if waiting for process termination was interrupted by daemon shutdown or explicit force-cancel while still alive. */
    processStopped: boolean;
    logPath: string;
    outputTail: string;
}

function assertValidIds(runId: string, stepId: string): void {
    if (!isValidAutomationRunId(runId)) {
        throw invalid(`Invalid automation run ID "${runId}"`);
    }
    if (!isValidAutomationStepId(stepId)) {
        throw invalid(`Invalid automation step ID "${stepId}"`);
    }
}

function logsRootDir(dataDir: string): string {
    return join(dataDir, 'automation-logs');
}

/**
 * Ensures `<dataDir>/automation-logs/<runId>` exists without following symlinks and stays strictly inside
 * `<dataDir>/automation-logs`.
 */
function ensureSafeRunDir(dataDir: string, runId: string): { realRoot: string; realRunDir: string } {
    if (!isValidAutomationRunId(runId)) {
        throw invalid(`Invalid automation run ID "${runId}"`);
    }
    const root = logsRootDir(dataDir);
    mkdirSync(root, { recursive: true });
    if (lstatSync(root).isSymbolicLink()) {
        throw invalid('Automation logs directory must not be a symbolic link');
    }
    const realRoot = realpathSync(root);

    const runDir = join(realRoot, runId);
    if (existsSync(runDir) && lstatSync(runDir).isSymbolicLink()) {
        throw invalid(`Automation log directory for run "${runId}" must not be a symbolic link`);
    }
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    if (lstatSync(runDir).isSymbolicLink()) {
        throw invalid(`Automation log directory for run "${runId}" must not be a symbolic link`);
    }
    const realRunDir = realpathSync(runDir);
    if (!isBelow(realRoot, realRunDir, { allowSelf: false })) {
        throw invalid(`Automation log path for run "${runId}" escaped the logs directory`);
    }
    return { realRoot, realRunDir };
}

/** Opens a file inside `realRunDir` for exclusive writing without following symlinks. */
function openSafeWriteFd(realRoot: string, realRunDir: string, fileName: string): { fd: number; path: string } {
    const filePath = join(realRunDir, fileName);
    if (!isBelow(realRoot, filePath, { allowSelf: false })) {
        throw invalid(`Automation file "${fileName}" escaped the logs directory`);
    }
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
        fd = openSync(filePath, flags, 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
            throw invalid(`Automation file "${fileName}" must not be a symbolic link`);
        }
        throw error;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw invalid(`Automation file "${fileName}" must be a regular file`);
        }
    } catch (error) {
        closeSync(fd);
        throw error;
    }
    return { fd, path: filePath };
}

/** Removes the logs of these runs. Only folders that are there are touched, so most of the IDs cost nothing. */
export function removeScriptLogs(dataDir: string, runIds: ReadonlySet<string>): void {
    const root = logsRootDir(dataDir);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return;
    for (const name of readdirSync(root)) {
        if (!isValidAutomationRunId(name) || !runIds.has(name)) continue;
        try {
            rmSync(join(root, name), { recursive: true, force: true });
        } catch (error) {
            console.warn(`[clowdy] automation logs of ${name} were not removed: ${errorMessage(error)}`);
        }
    }
}

export function scriptLogPath(dataDir: string, runId: string, stepId: string): string {
    assertValidIds(runId, stepId);
    return join(logsRootDir(dataDir), runId, `${stepId}.log`);
}

export function scriptContextPath(dataDir: string, runId: string, stepId: string): string {
    assertValidIds(runId, stepId);
    return join(logsRootDir(dataDir), runId, `${stepId}.context.json`);
}

/**
 * Builds the environment for an automation script using the daemon's shared inherited-environment policy
 * (`inheritedEnv`) scrubbed of secret variable names (`SECRET_NAMES`), then adds only `CLOWDY_CONTEXT`.
 * No daemon variable (`CLOWDY_*`), backend secret, or provider API key passes through.
 */
export function buildScriptEnv(
    contextFile: string,
    daemonEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
    const env = Object.fromEntries(
        Object.entries(inheritedEnv(daemonEnv)).filter(([name]) => !SECRET_NAMES.test(name))
    );
    env.CLOWDY_CONTEXT = contextFile;
    return env;
}

function anyBelowAlive(
    below: readonly Below[],
    checkAlive: (pid: number) => boolean,
    checkGroupAlive: (pgid: number) => boolean
): boolean {
    if (process.platform === 'win32') return false;
    const seenGroups = new Set<number>();
    for (const entry of below) {
        if (entry.pid > 1 && checkAlive(entry.pid)) return true;
        if (entry.pgid > 1 && !seenGroups.has(entry.pgid)) {
            seenGroups.add(entry.pgid);
            if (checkGroupAlive(entry.pgid)) return true;
        }
    }
    return false;
}

function sleepUntilOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        signal?.addEventListener('abort', done, { once: true });
    });
}

function mergeBelow(a: readonly Below[], b: readonly Below[]): Below[] {
    const seen = new Set<number>();
    const out: Below[] = [];
    for (const entry of [...a, ...b]) {
        if (seen.has(entry.pid)) continue;
        seen.add(entry.pid);
        out.push(entry);
    }
    return out;
}

/**
 * Ends a running script's whole process tree and waits until the group and any known descendants are confirmed gone.
 * Never abandons the wait on a timer after SIGKILL: keeps checking at a calm interval (`pollMs`) until the tree
 * actually exits or `options.signal` aborts (daemon shutdown or explicit force-cancel).
 * Returns `{ stopped: true }` only when termination is confirmed.
 */
export async function terminateProcessTree(
    pid: number,
    graceMs: number,
    initialBelow: readonly Below[] = [],
    options: ProcessStopOptions = {}
): Promise<{ stopped: boolean }> {
    const checkAlive = options.liveness?.isAlive ?? isAlive;
    const checkGroupAlive = options.liveness?.isGroupAlive ?? processGroupAlive;
    const pollMs = Math.max(10, options.pollMs ?? DEFAULT_STOPPING_POLL_MS);

    if (process.platform === 'win32') {
        try {
            const killer = Bun.spawn(['taskkill', '/PID', String(pid), '/T', '/F'], {
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'ignore',
                windowsHide: true,
            });
            await killer.exited;
        } catch {
            // Tree already exited or taskkill unavailable.
        }
        if (checkAlive(pid)) {
            options.onWaiting?.(pid);
            while (!options.signal?.aborted && checkAlive(pid)) {
                await sleepUntilOrAbort(pollMs, options.signal);
            }
        }
        return { stopped: !checkAlive(pid) };
    }

    const below = mergeBelow(initialBelow, processesBelow(pid));
    killTree(pid, 'SIGTERM');
    signalBelow(below, pid, 'SIGTERM');

    const treeAlive = () =>
        checkGroupAlive(pid) || checkAlive(pid) || anyBelowAlive(below, checkAlive, checkGroupAlive);

    const graceDeadline = Date.now() + Math.max(50, graceMs);
    while (!options.signal?.aborted && Date.now() < graceDeadline && treeAlive()) {
        await sleepUntilOrAbort(25, options.signal);
    }

    if (options.signal?.aborted) {
        return { stopped: !treeAlive() };
    }

    if (treeAlive()) {
        killTree(pid, 'SIGKILL');
        signalBelow(below, pid, 'SIGKILL');
        // Brief check for immediate kernel reap before reporting a lingering process.
        await sleepUntilOrAbort(25, options.signal);

        if (treeAlive()) {
            options.onWaiting?.(pid);
            while (!options.signal?.aborted && treeAlive()) {
                await sleepUntilOrAbort(pollMs, options.signal);
            }
        }
    }

    return { stopped: !treeAlive() };
}

/**
 * Stops a script process tree that survived a daemon restart, verifying the recorded start time first so a
 * recycled PID is never signalled. Never forgets a still-alive process after a timer: waits calmly until
 * confirmed gone or `options.signal` aborts (daemon shutdown or explicit force-cancel).
 * Returns `{ found, stopped }` where `stopped` is true only when no original process remains alive.
 */
export async function killInterruptedScript(
    ref: RunProcess,
    graceMs: number,
    options: ProcessStopOptions = {}
): Promise<{ found: boolean; stopped: boolean }> {
    const checkSame = options.liveness?.isSameProcess ?? isSameProcess;
    const checkAlive = options.liveness?.isAlive ?? isAlive;
    const checkGroupAlive = options.liveness?.isGroupAlive ?? processGroupAlive;
    const pollMs = Math.max(10, options.pollMs ?? DEFAULT_STOPPING_POLL_MS);

    if (!checkSame(ref)) {
        return { found: false, stopped: true };
    }

    if (process.platform === 'win32') {
        const res = await terminateProcessTree(ref.pid, graceMs, [], options);
        return { found: true, stopped: res.stopped };
    }

    const pgid = ref.pgid ?? ref.pid;
    const below = processesBelow(ref.pid);
    signalProcess(ref, 'SIGTERM');
    signalBelow(below, pgid, 'SIGTERM');

    const treeAlive = () =>
        checkAlive(ref.pid) || checkGroupAlive(pgid) || anyBelowAlive(below, checkAlive, checkGroupAlive);

    const graceDeadline = Date.now() + Math.max(50, graceMs);
    while (!options.signal?.aborted && Date.now() < graceDeadline && treeAlive()) {
        await sleepUntilOrAbort(25, options.signal);
    }

    if (options.signal?.aborted) {
        return { found: true, stopped: !treeAlive() };
    }

    if (treeAlive()) {
        signalProcess(ref, 'SIGKILL');
        signalBelow(below, pgid, 'SIGKILL');
        await sleepUntilOrAbort(25, options.signal);

        if (treeAlive()) {
            options.onWaiting?.(ref.pid);
            while (!options.signal?.aborted && treeAlive()) {
                await sleepUntilOrAbort(pollMs, options.signal);
            }
        }
    }

    return { found: true, stopped: !treeAlive() };
}

/**
 * Executes a shell script step with the daemon user's rights, writing `CLOWDY_CONTEXT` as a credential-free JSON file,
 * streaming stdout and stderr to a log file, and enforcing timeout and cancellation across the entire process tree.
 */
export async function runAutomationScript(input: RunScriptInput): Promise<RunScriptResult> {
    assertValidIds(input.runId, input.stepId);
    const { realRoot, realRunDir } = ensureSafeRunDir(input.dataDir, input.runId);

    const contextFd = openSafeWriteFd(realRoot, realRunDir, `${input.stepId}.context.json`);
    const contextFile = contextFd.path;
    try {
        writeFileSync(contextFd.fd, `${JSON.stringify(input.context, null, 2)}\n`, 'utf8');
    } finally {
        closeSync(contextFd.fd);
    }

    const logPath = join(realRunDir, `${input.stepId}.log`);
    if (input.signal.aborted) {
        return { exitCode: null, timedOut: false, cancelled: true, processStopped: true, logPath, outputTail: '' };
    }

    const logFd = openSafeWriteFd(realRoot, realRunDir, `${input.stepId}.log`);
    const logStream = createWriteStream(logFd.path, { fd: logFd.fd, autoClose: true });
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
        env: buildScriptEnv(contextFile, input.daemonEnv),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
    });

    const recordedProcess: RunProcess | undefined =
        child.pid !== undefined
            ? describeProcess({
                  pid: child.pid,
                  ...(process.platform !== 'win32' && { pgid: child.pid }),
                  startedAt: Date.now(),
              })
            : undefined;

    let timedOut = false;
    let cancelled = false;
    let terminationPromise: Promise<{ stopped: boolean }> | undefined;

    const terminate = () => {
        if (terminationPromise || child.pid === undefined) return;
        const pid = child.pid;
        const below = processesBelow(pid);
        terminationPromise = terminateProcessTree(pid, input.graceMs, below, {
            signal: input.forceStopSignal,
            pollMs: input.stoppingPollMs,
            liveness: input.processLiveness,
            onWaiting: input.onWaitingProcess,
        });
    };

    input.onSpawn?.({ kill: terminate, ...(recordedProcess && { process: recordedProcess }) });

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
        let settled = false;
        const settle = (value: { exitCode: number | null; signal?: string }) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        child.once('error', error => {
            appendOutput(Buffer.from(`${error.message}\n`, 'utf8'));
            settle({ exitCode: 1 });
        });
        child.once('close', (code, sig) => {
            settle({ exitCode: code, ...(sig && { signal: sig }) });
        });
    });

    clearTimeout(timeoutTimer);
    input.signal.removeEventListener('abort', onAbort);

    // Wait for the whole process tree to be confirmed gone whenever cancellation or timeout fired,
    // even if the shell itself already closed while a descendant ignored SIGTERM and redirected stdio.
    let processStopped = true;
    if (terminationPromise) {
        const result = await terminationPromise;
        processStopped = result.stopped;
    }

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
        processStopped,
        logPath: logFd.path,
        outputTail,
    };
}

/**
 * Safely reads the tail of a script step's log file for `clowdy automation log`, enforcing ID validation,
 * containment inside `<dataDir>/automation-logs`, and `O_NOFOLLOW`.
 */
export function readScriptLog(
    dataDir: string,
    runId: string,
    stepId: string,
    tailLines = 200
): { content: string; truncated: boolean } {
    assertValidIds(runId, stepId);
    const root = logsRootDir(dataDir);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) {
        return { content: '', truncated: false };
    }
    const realRoot = realpathSync(root);
    const runDir = join(realRoot, runId);
    if (!existsSync(runDir)) {
        return { content: '', truncated: false };
    }
    if (lstatSync(runDir).isSymbolicLink()) {
        throw invalid(`Automation log directory for run "${runId}" must not be a symbolic link`);
    }
    const candidate = join(runDir, `${stepId}.log`);
    if (!existsSync(candidate)) {
        return { content: '', truncated: false };
    }

    let realTarget: string;
    try {
        realTarget = realpathSync(candidate);
    } catch {
        return { content: '', truncated: false };
    }
    if (!isBelow(realRoot, realTarget, { allowSelf: false })) {
        throw invalid(`Automation log for step "${stepId}" escaped the logs directory`);
    }

    let fd: number;
    try {
        fd = openSync(realTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
            throw invalid(`Automation log for step "${stepId}" must not be a symbolic link`);
        }
        return { content: '', truncated: false };
    }

    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw invalid(`Automation log for step "${stepId}" must be a regular file`);
        }
        const maxBytes = MAX_SCRIPT_LOG_FILE_BYTES + 4096;
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
            const read = readSync(fd, buf, 0, buf.length, null);
            if (read === 0) break;
            const take = Math.min(read, maxBytes - total);
            if (take > 0) {
                chunks.push(Buffer.from(buf.subarray(0, take)));
                total += take;
            }
            if (total >= maxBytes) break;
        }
        const raw = Buffer.concat(chunks, total).toString('utf8');
        const lines = raw.split(/\r?\n/);
        if (lines.length <= tailLines) {
            return { content: raw, truncated: false };
        }
        return { content: lines.slice(-tailLines).join('\n'), truncated: true };
    } finally {
        closeSync(fd);
    }
}

function resolveScriptTellTarget(
    runtime: StepRuntime,
    step: AutomationScriptStep,
    lane: LaneContext,
    runId: AutomationRunId
): string | undefined {
    if (step.if_fails === 'stop') return undefined;
    if (step.if_fails && typeof step.if_fails === 'object') return step.if_fails.tell;
    // Default: tell the most recent earlier root agent in scope, or most recent earlier agent if any.
    const stored = getStoredAutomationRun(runtime.deps.store.db, runId);
    if (!stored) return undefined;
    for (let i = lane.recentAgents.length - 1; i >= 0; i--) {
        const id = lane.recentAgents[i]!;
        const ref = stored.runtimeState.agentChats[id];
        if (ref && !ref.isThread) return id;
    }
    for (let i = lane.recentAgents.length - 1; i >= 0; i--) {
        const id = lane.recentAgents[i]!;
        if (stored.runtimeState.agentChats[id]) return id;
    }
    return undefined;
}

async function handleScriptFailure(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    step: AutomationScriptStep,
    lane: LaneContext,
    signal: AbortSignal,
    outcome: {
        exitCode: number | null;
        timedOut: boolean;
        reason?: string;
        failureMessage: string;
        outputTail: string;
        logPath?: string;
    }
): Promise<void> {
    const { runId } = live;

    const tellAgentId = resolveScriptTellTarget(runtime, step, lane, runId);
    if (!tellAgentId) {
        runtime.deps.store.tx(() => {
            const current = getStoredAutomationRun(runtime.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === step.script);
            if (!current || !row) return;
            const at = runtime.now();
            row.state = 'failed';
            row.exitCode = outcome.exitCode ?? undefined;
            if (outcome.logPath) row.logPath = outcome.logPath;
            row.outputTail = outcome.outputTail;
            row.error = outcome.failureMessage;
            row.finishedAt = at;
            updateAutomationStep(runtime.deps.store.db, runId, row);
            delete current.runtimeState.activeSteps[step.script];
            updateAutomationRun(runtime.deps.store.db, current);
            const event = appendAutomationRunEvent(runtime.deps.store.db, runId, 'step.updated', current.run, at, row);
            runtime.publishEvent(current, event);
        });
        throw new Error(outcome.failureMessage);
    }

    const latest = getStoredAutomationRun(runtime.deps.store.db, runId)!;
    const targetRef = latest.runtimeState.agentChats[tellAgentId];
    if (!targetRef) {
        const tellLabel = runStepDisplayName(latest.run, tellAgentId);
        runtime.failStepRow(live, step.script, `${outcome.failureMessage} (agent "${tellLabel}" has no chat)`);
        throw new Error(outcome.failureMessage);
    }

    // Persist the script's finished outcome (exit code, log, output tail) BEFORE waiting for the chat lock,
    // so a daemon restart while waiting for the lock knows the script already exited with this exact result.
    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, runId);
        const row = current?.run.steps.find(candidate => candidate.stepId === step.script);
        if (!current || !row) return;
        row.exitCode = outcome.exitCode ?? undefined;
        if (outcome.logPath) row.logPath = outcome.logPath;
        row.outputTail = outcome.outputTail;
        row.targetAgentId = tellAgentId;
        updateAutomationStep(runtime.deps.store.db, runId, row);
        const active = current.runtimeState.activeSteps[step.script] ?? {
            stepId: step.script,
            kind: 'script',
            phase: 'running',
            folderPath: lane.folderPath,
            ...(lane.workspaceId && { workspaceId: lane.workspaceId }),
        };
        delete active.process;
        active.scriptOutcome = outcome;
        active.targetAgentId = tellAgentId;
        current.runtimeState.activeSteps[step.script] = active;
        updateAutomationRun(runtime.deps.store.db, current);
    });

    await runtime.withChatLock(live, targetRef.chatId, signal, async () => {
        runtime.checkSignal(live, signal);
        await drainPendingReportsForChat(runtime, live, step.script, targetRef.chatId, signal);
        runtime.checkSignal(live, signal);
        const prompt = scriptFailurePrompt(latest.run, step, {
            exitCode: outcome.exitCode,
            timedOut: outcome.timedOut,
            ...(outcome.reason && { reason: outcome.reason }),
            outputTail: outcome.outputTail,
            logPath: outcome.logPath,
        });
        runtime.deps.store.tx(() => {
            const current = getStoredAutomationRun(runtime.deps.store.db, runId)!;
            const row = current.run.steps.find(candidate => candidate.stepId === step.script)!;
            const at = runtime.now();
            unarchiveChatChain(runtime.deps.store, targetRef.chatId, at);
            setChatAutomation(runtime.deps.store.db, targetRef.chatId, runId, step.script);
            const delivery = deliverAutomationMessageInTx(
                runtime.deps,
                runtime.now,
                current.run,
                step.script,
                targetRef.chatId,
                prompt
            );
            row.chatId = targetRef.chatId;
            row.targetAgentId = tellAgentId;
            row.exitCode = outcome.exitCode ?? undefined;
            if (outcome.logPath) row.logPath = outcome.logPath;
            row.outputTail = outcome.outputTail;
            row.reminders = 0;
            row.attempts = 1;
            updateAutomationStep(runtime.deps.store.db, runId, row);
            current.runtimeState.activeSteps[step.script] = {
                stepId: step.script,
                kind: 'script',
                phase: 'telling_agent',
                scriptHandedOff: true,
                scriptOutcome: outcome,
                chatId: targetRef.chatId,
                targetAgentId: tellAgentId,
                folderPath: lane.folderPath,
                ...(lane.workspaceId && { workspaceId: lane.workspaceId }),
                ...(delivery.afterSeq !== undefined && { afterSeq: delivery.afterSeq }),
                ...(delivery.queuedMessageId && { queuedMessageId: delivery.queuedMessageId }),
            };
            updateAutomationRun(runtime.deps.store.db, current);
            const event = appendAutomationRunEvent(runtime.deps.store.db, runId, 'step.updated', current.run, at, row);
            runtime.publishEvent(current, event);
        });

        await waitForRootOrContinueStep(runtime, live, step.script, targetRef.chatId, signal);
    });
}

/**
 * Runs one script step: recovers interrupted scripts without silent rerun (stopping any surviving process first),
 * executes the shell command in a scrubbed environment, and routes failures through `if_fails`.
 */
export async function executeScriptStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    step: AutomationScriptStep,
    lane: LaneContext,
    signal: AbortSignal
): Promise<void> {
    const { runId } = live;
    const stored = getStoredAutomationRun(runtime.deps.store.db, runId);
    if (!stored) throw runtime.cancelledError('Automation run removed');
    const stepRow = stored.run.steps.find(candidate => candidate.stepId === step.script)!;

    if (stepRow.state === 'succeeded') return;

    // 1. Resuming a script failure already handed off to an agent before restart, regardless of whether the step
    // is currently waiting for a person, between crash retries, or waiting on a durable question.
    const existingActive = stored.runtimeState.activeSteps[step.script];
    if (
        existingActive &&
        (existingActive.scriptHandedOff || existingActive.phase === 'telling_agent') &&
        existingActive.chatId
    ) {
        resumeInterruptedChatIfNeeded(runtime, runId, step.script, existingActive.chatId, existingActive);
        await runtime.withChatLock(live, existingActive.chatId, signal, () =>
            waitForRootOrContinueStep(runtime, live, step.script, existingActive.chatId!, signal)
        );
        return;
    }

    // 2. Resuming a script that already finished with a recorded failure outcome before restart while waiting
    // for its target chat lock: tell the agent that recorded outcome without rerunning or marking interrupted.
    if (existingActive?.scriptOutcome) {
        await handleScriptFailure(runtime, live, step, lane, signal, existingActive.scriptOutcome);
        return;
    }

    // 3. Script was running when the daemon restarted: NEVER rerun it silently.
    // Stop any surviving process tree first, never clearing `process` while it may still be alive.
    if (existingActive && !existingActive.scriptHandedOff) {
        let reportedProcessWait = false;
        if (existingActive.process) {
            const killed = await killInterruptedScript(
                existingActive.process,
                runtime.deps.config.timings.killGraceMs,
                {
                    signal: live.forceStopController.signal,
                    pollMs: runtime.stoppingPollMs,
                    liveness: runtime.processLiveness,
                    onWaiting: pid => {
                        reportedProcessWait = true;
                        runtime.setStepWaitingReason(live, step.script, `Waiting for the process ${pid} to end`);
                    },
                }
            );
            if (!killed.stopped) {
                // Daemon shutting down or explicit force-cancel: keep `active.process` persisted.
                if (runtime.isShuttingDown(live)) throw runtime.shutdownError();
                throw runtime.cancelledError('Stopped waiting for process');
            }
            if (reportedProcessWait) {
                runtime.setStepWaitingReason(live, step.script, undefined);
            }
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                const active = current?.runtimeState.activeSteps[step.script];
                if (!current || !active) return;
                delete active.process;
                updateAutomationRun(runtime.deps.store.db, current);
            });
        }
        runtime.checkSignal(live, signal);

        const { content: partialTail } = readScriptLog(runtime.deps.config.dataDir, runId, step.script, 200);
        const logPath = scriptLogPath(runtime.deps.config.dataDir, runId, step.script);
        const scriptLabel = step.name?.trim() || step.script;
        const failureMessage = `Script "${scriptLabel}" was ${SCRIPT_RESTART_INTERRUPTED_REASON}`;
        await handleScriptFailure(runtime, live, step, lane, signal, {
            exitCode: null,
            timedOut: false,
            reason: `was ${SCRIPT_RESTART_INTERRUPTED_REASON}`,
            failureMessage,
            outputTail: partialTail,
            logPath,
        });
        return;
    }

    const priorResults: Record<string, string> = {};
    for (const candidate of stored.run.steps) {
        if (candidate.state === 'succeeded' && candidate.result !== undefined) {
            priorResults[candidate.stepId] = candidate.result;
        }
    }

    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, runId)!;
        const row = current.run.steps.find(candidate => candidate.stepId === step.script)!;
        const at = runtime.now();
        row.state = 'running';
        row.folderPath = lane.folderPath;
        if (lane.workspaceId) row.workspaceId = lane.workspaceId;
        row.attempts = Math.max(1, row.attempts + 1);
        row.startedAt = at;
        delete row.error;
        delete row.finishedAt;
        updateAutomationStep(runtime.deps.store.db, runId, row);
        current.runtimeState.activeSteps[step.script] = {
            stepId: step.script,
            kind: 'script',
            phase: 'running',
            folderPath: lane.folderPath,
            ...(lane.workspaceId && { workspaceId: lane.workspaceId }),
        };
        updateAutomationRun(runtime.deps.store.db, current);
        const event = appendAutomationRunEvent(runtime.deps.store.db, runId, 'step.updated', current.run, at, row);
        runtime.publishEvent(current, event);
    });

    const timeoutMinutes =
        step.timeout_minutes ?? stored.run.snapshot.limits?.script_minutes ?? DEFAULT_AUTOMATION_SCRIPT_MINUTES;
    const timeoutMs = runtime.scriptTimeoutMsOverride ?? timeoutMinutes * 60_000;

    let scriptResult: RunScriptResult;
    let reportedProcessWait = false;
    try {
        scriptResult = await runAutomationScript({
            dataDir: runtime.deps.config.dataDir,
            runId,
            stepId: step.script,
            command: step.run,
            cwd: lane.folderPath,
            timeoutMs,
            graceMs: runtime.deps.config.timings.killGraceMs,
            context: {
                runId,
                automation: stored.run.automationName,
                step: step.script,
                subject: stored.run.subject,
                folder: lane.folderPath,
                trigger: stored.run.trigger,
                results: priorResults,
            },
            signal,
            forceStopSignal: live.forceStopController.signal,
            stoppingPollMs: runtime.stoppingPollMs,
            processLiveness: runtime.processLiveness,
            onWaitingProcess: pid => {
                reportedProcessWait = true;
                runtime.setStepWaitingReason(live, step.script, `Waiting for the process ${pid} to end`);
            },
            onSpawn: handle => {
                live.activeScripts.set(step.script, { kill: handle.kill });
                if (handle.process) {
                    runtime.deps.store.tx(() => {
                        const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                        const active = current?.runtimeState.activeSteps[step.script];
                        if (!current || !active) return;
                        active.process = handle.process;
                        updateAutomationRun(runtime.deps.store.db, current);
                    });
                }
            },
        });
    } finally {
        live.activeScripts.delete(step.script);
        if (reportedProcessWait) {
            runtime.setStepWaitingReason(live, step.script, undefined);
        }
    }

    if (runtime.isShuttingDown(live)) throw runtime.shutdownError();
    if (scriptResult.cancelled || signal.aborted) {
        // Keep `active.process` recorded if termination was not confirmed!
        if (scriptResult.processStopped) {
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                const active = current?.runtimeState.activeSteps[step.script];
                if (!current || !active) return;
                delete active.process;
                updateAutomationRun(runtime.deps.store.db, current);
            });
        }
        throw signal.reason instanceof Error ? signal.reason : runtime.cancelledError();
    }

    if (!scriptResult.timedOut && scriptResult.exitCode === 0) {
        runtime.deps.store.tx(() => {
            const current = getStoredAutomationRun(runtime.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === step.script);
            if (!current || !row) return;
            const at = runtime.now();
            row.state = 'succeeded';
            row.exitCode = 0;
            row.logPath = scriptResult.logPath;
            row.outputTail = scriptResult.outputTail;
            row.result = scriptResult.outputTail || 'Exit code 0';
            row.finishedAt = at;
            updateAutomationStep(runtime.deps.store.db, runId, row);
            delete current.runtimeState.activeSteps[step.script];
            updateAutomationRun(runtime.deps.store.db, current);
            const event = appendAutomationRunEvent(runtime.deps.store.db, runId, 'step.updated', current.run, at, row);
            runtime.publishEvent(current, event);
        });
        return;
    }

    const scriptLabel = step.name?.trim() || step.script;
    const failureMessage = scriptResult.timedOut
        ? `Script "${scriptLabel}" timed out after ${timeoutMs} ms`
        : `Script "${scriptLabel}" exited with code ${scriptResult.exitCode ?? 'unknown'}`;

    await handleScriptFailure(runtime, live, step, lane, signal, {
        exitCode: scriptResult.exitCode,
        timedOut: scriptResult.timedOut,
        failureMessage,
        outputTail: scriptResult.outputTail,
        logPath: scriptResult.logPath,
    });
}
