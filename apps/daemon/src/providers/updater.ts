import { tmpdir } from 'node:os';

import { runProgram } from '../process/run';

import type { Provider } from './types';

/** A download and an install of a whole client can take a while on a slow line. */
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT = 64 * 1024;
/** The CLI's own words reach a card: the last few lines, cut short. */
const TAIL_LINES = 3;
const TAIL_CHARS = 400;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are the point
const ESCAPES = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-9;?]*[ -/]*[@-~]|\u001B[@-Z\\-_]/g;

/** A progress bar redraws one line with carriage returns: only what it ended on says anything. */
const lastRedraw = (line: string): string =>
    line
        .split('\r')
        .filter(part => part.trim())
        .at(-1)
        ?.trim() ?? '';

/** What a program said last: escape sequences and progress redraws removed, the final few lines of what is left. */
export function outputTail(output: string): string {
    const lines = output.replace(ESCAPES, '').split('\n').map(lastRedraw).filter(Boolean);
    const tail = lines.slice(-TAIL_LINES).join(' ');

    return tail.length > TAIL_CHARS ? `…${tail.slice(-TAIL_CHARS)}` : tail;
}

/** The command a person would type for `updater` of `provider`, as the card shows it. */
export function updateCommand(provider: Provider): string | undefined {
    const program = provider.spec.programs[0];

    return provider.updater && program ? [program, ...provider.updater.args].join(' ') : undefined;
}

export interface UpdaterRun {
    /** Whether the CLI's own updater ended with exit code 0. */
    ok: boolean;
    /** What it printed last, or why it did not run. */
    message: string;
}

/**
 * Runs the CLI's own updater: the program the registry found, in the environment a probe of the agent gets, from a neutral folder, with standard input closed, to its end or
 * the deadline. Nothing is thrown: the failure is the message, in the CLI's own words when it printed any.
 */
export async function runUpdater(
    provider: Provider,
    target: { program: string; env: Record<string, string> },
    signal: AbortSignal
): Promise<UpdaterRun> {
    const updater = provider.updater;

    if (!updater) {
        return { ok: false, message: `${provider.spec.name} has no updater of its own` };
    }

    const command = updateCommand(provider)!;
    const run = await runProgram(target.program, [...updater.args], {
        env: target.env,
        cwd: tmpdir(),
        timeoutMs: UPDATE_TIMEOUT_MS,
        maxChars: OUTPUT_LIMIT,
        signal,
    });

    if (run.error === 'stopped') {
        return { ok: false, message: 'The update was interrupted' };
    }

    if (run.error) {
        return { ok: false, message: `\`${command}\` could not start: ${run.error}` };
    }

    if (run.timedOut) {
        return { ok: false, message: `\`${command}\` did not finish in ${UPDATE_TIMEOUT_MS / 60_000} minutes` };
    }

    const said = outputTail(`${run.stdout}\n${run.stderr}`);

    if (run.code !== 0) {
        return { ok: false, message: said || `\`${command}\` ended with exit code ${run.code ?? 'unknown'}` };
    }

    return { ok: true, message: said };
}
