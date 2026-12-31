import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { runProgram } from '../process/run';

import type { RunOptions, RunResult } from '../process/run';

type ProgramRunner = (command: string, args: string[], options: RunOptions) => Promise<RunResult>;

import type { Provider, UpdateCheck } from './types';

type Env = Record<string, string>;
type WindowsInstaller = NonNullable<Provider['windowsInstaller']>;

/** A download and an install of a whole client can take a while on a slow line. */
const UPDATE_TIMEOUT_MS = 10 * 60_000;
/** An installer fetches and unpacks a whole client, and some install their own tools first. */
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const SCRIPT_LIMIT = 2 * 1024 * 1024;
/** Long enough for a CLI that asks its vendor over the network; `ReleaseChecks` gives its own check the same. */
export const CHECK_TIMEOUT_MS = 20_000;
const OUTPUT_LIMIT = 64 * 1024;
/** The CLI's own words reach a card: the last few lines, cut short. */
const TAIL_LINES = 3;
const TAIL_CHARS = 400;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are the point
const ESCAPES = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-9;?]*[ -/]*[@-~]|\u001B[@-Z\\-_]/g;

/** Recent output for the update window, without terminal control sequences. */
export function outputLog(output: string): string {
    return (
        output
            .replace(ESCAPES, '')
            // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control characters from untrusted output
            .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
            .slice(-4096)
    );
}

/** A progress bar redraws one line with carriage returns: only what it ended on says anything, and of curl's row of `#` only the percent beside it. */
const lastRedraw = (line: string): string =>
    line
        .split('\r')
        .filter(part => part.trim())
        .at(-1)
        ?.trim()
        .replace(/^#[#=O\s-]*(?=\d|$)/, '') ?? '';

/** What a program said last: escape sequences and progress redraws removed, the final few lines of what is left. */
export function outputTail(output: string): string {
    const lines = output.replace(ESCAPES, '').split('\n').map(lastRedraw).filter(Boolean);
    const tail = lines.slice(-TAIL_LINES).join(' ');

    return tail.length > TAIL_CHARS ? `…${tail.slice(-TAIL_CHARS)}` : tail;
}

/**
 * Names of variables a downloaded installer never gets, whoever's they are: it runs a script from the internet, and what it needs of the person's environment is the
 * home folder, the search path and the proxy, not a key.
 */
export const SECRET_NAMES = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

/** The command a person would type for `updater` of `provider`, as the card shows it: under the name the program was found by, or its first name. */
export function updateCommand(provider: Provider, found?: string): string | undefined {
    const program = (found && basename(found)) || provider.spec.programs[0];

    return provider.updater && program ? [program, ...provider.updater.args].join(' ') : undefined;
}

export interface UpdaterRun {
    /** Whether the program ended with exit code 0. */
    ok: boolean;
    /** What it printed last, or why it did not run. */
    message: string;
}

/** What a program that ended came to, in its own words when it printed any. */
function outcome(
    run: RunResult,
    command: string,
    timeoutMs: number,
    what: string,
    explain?: (output: string) => string | undefined
): UpdaterRun {
    if (run.error === 'stopped') {
        return { ok: false, message: `The ${what} was interrupted` };
    }

    if (run.error) {
        return { ok: false, message: `\`${command}\` could not start: ${run.error}` };
    }

    if (run.timedOut) {
        return { ok: false, message: `\`${command}\` did not finish in ${timeoutMs / 60_000} minutes` };
    }

    const said = outputTail(`${run.stdout}\n${run.stderr}`);

    if (run.code !== 0) {
        return {
            ok: false,
            message:
                explain?.(`${run.stdout}\n${run.stderr}`) ||
                said ||
                `\`${command}\` ended with exit code ${run.code ?? 'unknown'}`,
        };
    }

    return { ok: true, message: said };
}

/** The program of a CLI that updates itself, with the environment and the neutral folder it runs in (`neutralDir`). */
export interface UpdaterTarget {
    program: string;
    env: Env;
    cwd: string;
}

/**
 * Runs the CLI's own updater: the program the registry found, in the environment a probe of the agent gets, from a neutral folder, with standard input closed, to its end or
 * the deadline. Nothing is thrown: the failure is the message, in the CLI's own words when it printed any. `onOutput` hears what it prints as it prints it.
 */
export async function runUpdater(
    provider: Provider,
    target: UpdaterTarget,
    signal: AbortSignal,
    onOutput?: (text: string) => void,
    runner: ProgramRunner = runProgram
): Promise<UpdaterRun> {
    const updater = provider.updater;

    if (!updater) {
        return { ok: false, message: `${provider.spec.name} has no updater of its own` };
    }

    const run = await runner(target.program, [...updater.args], {
        env: target.env,
        cwd: target.cwd,
        timeoutMs: UPDATE_TIMEOUT_MS,
        maxChars: OUTPUT_LIMIT,
        signal,
        ...(onOutput && { onStdout: onOutput, onStderr: onOutput }),
    });

    return outcome(run, updateCommand(provider)!, UPDATE_TIMEOUT_MS, 'update');
}

/** The vendor's installer as a person would type it, for the card: `curl -fsSL https://claude.ai/install.sh | bash`. */
export function installCommand(provider: Provider): string | undefined {
    const installer = provider.installer;

    if (!installer) {
        return undefined;
    }

    const args = installer.args?.length ? ` -s -- ${installer.args.join(' ')}` : '';

    return `curl -fsSL ${installer.url} | ${installer.shell}${args}`;
}

export function windowsInstallCommand(installer: WindowsInstaller): string {
    const download = `Invoke-RestMethod '${installer.url}'`;
    return installer.switches?.length
        ? `& ([scriptblock]::Create((${download}))) ${installer.switches.join(' ')}`
        : `${download} | Invoke-Expression`;
}

// The vendor's documented scriptblock entry point, with the already downloaded script and
// declared switches passed as data. No user input becomes part of the PowerShell command.
const WINDOWS_INSTALLER_COMMAND = Buffer.from(
    `
    $ErrorActionPreference = 'Stop'
    $flags = @{}
    foreach ($flag in (ConvertFrom-Json -InputObject $env:CLOWDY_INSTALL_SWITCHES)) {
        $flags[$flag.TrimStart('-')] = $true
    }
    $installer = [ScriptBlock]::Create([IO.File]::ReadAllText($env:CLOWDY_INSTALL_SCRIPT))
    $reportsExitCode = $env:CLOWDY_INSTALL_REPORTS_EXIT_CODE -eq '1'
    Remove-Item Env:CLOWDY_INSTALL_SCRIPT, Env:CLOWDY_INSTALL_SWITCHES, Env:CLOWDY_INSTALL_REPORTS_EXIT_CODE
    & $installer @flags
    if (-not $?) { exit 1 }
    if ($reportsExitCode -and $null -ne $LASTEXITCODE) { exit $LASTEXITCODE }
    exit 0
    `,
    'utf16le'
).toString('base64');

/** A script that has not arrived in this long is not coming: the job must end, since it holds the card's button. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Reads a body as text, giving up as soon as it is longer than `limit` bytes, whatever its headers said or whether it was compressed. */
export async function readLimited(response: Response, limit: number): Promise<string | undefined> {
    const reader = response.body?.getReader();

    if (!reader) {
        const text = await response.text();

        return text.length > limit ? undefined : text;
    }

    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        size += value.length;

        if (size > limit) {
            await reader.cancel().catch(() => undefined);

            return undefined;
        }

        chunks.push(value);
    }

    return Buffer.concat(chunks).toString('utf8');
}

/**
 * The script of an installer, from its own address over https (it may be sent on, over https), and nothing else: a page that is not a script is no installer. It has a
 * deadline of its own and is cut off at `SCRIPT_LIMIT` bytes as it is read.
 */
async function fetchScript(
    url: string,
    fetcher: typeof fetch,
    signal: AbortSignal,
    timeoutMs: number,
    powershell: boolean
): Promise<string> {
    const response = await fetcher(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: 'follow',
    });

    if (!response.ok) {
        throw new Error(`The installer could not be downloaded (HTTP ${response.status})`);
    }

    if (response.url && !response.url.startsWith('https://')) {
        throw new Error('The installer was sent to an address that is not https');
    }

    const length = Number(response.headers.get('content-length') ?? 0);
    const script = length > SCRIPT_LIMIT ? undefined : await readLimited(response, SCRIPT_LIMIT);

    if (script === undefined) {
        throw new Error('The installer is larger than an installer should be');
    }

    const isScript = powershell ? /^(?:#|<#|\$|\[|param\b)/i.test(script.trimStart()) : script.startsWith('#!');
    if (!isScript) {
        throw new Error('The installer address did not return a script');
    }

    return script;
}

/**
 * Runs the vendor's installer for a client that is not on this machine: the script is fetched here (not piped from `curl`), kept in a folder of its own that ends
 * with the run, and given to the shell with standard input closed, in the environment of an agent (the person's own, minus the keys an agent never gets) from that
 * folder. Nothing is thrown: the failure is the message, in the installer's own words when it printed any.
 */
export async function runInstaller(
    provider: Provider,
    options: {
        shell: string;
        env: Env;
        fetcher: typeof fetch;
        signal: AbortSignal;
        onOutput?: (text: string) => void;
        downloadTimeoutMs?: number;
        runner?: ProgramRunner;
        windows?: WindowsInstaller;
    }
): Promise<UpdaterRun> {
    const { windows } = options;
    const installer = windows ?? provider.installer;

    if (!installer) {
        return { ok: false, message: `${provider.spec.name} has no installer of its own` };
    }

    let script: string;

    try {
        script = await fetchScript(
            installer.url,
            options.fetcher,
            options.signal,
            options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
            !!windows
        );
    } catch (error) {
        return {
            ok: false,
            message: options.signal.aborted
                ? 'The installation was interrupted'
                : error instanceof Error && error.name === 'TimeoutError'
                  ? 'The installer could not be downloaded in time'
                  : error instanceof Error
                    ? error.message
                    : String(error),
        };
    }

    const dir = mkdtempSync(join(tmpdir(), 'clowdy-install-'));

    try {
        const file = join(dir, windows ? 'install.ps1' : 'install.sh');

        writeFileSync(file, script, { mode: 0o600 });

        const args = windows
            ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_INSTALLER_COMMAND]
            : [file, ...(provider.installer?.args ?? [])];
        const env = windows
            ? {
                  ...options.env,
                  CLOWDY_INSTALL_SCRIPT: file,
                  CLOWDY_INSTALL_SWITCHES: JSON.stringify(windows.switches ?? []),
                  CLOWDY_INSTALL_REPORTS_EXIT_CODE: windows.reportsExitCode ? '1' : '0',
              }
            : options.env;
        const run = await (options.runner ?? runProgram)(options.shell, args, {
            env,
            cwd: dir,
            timeoutMs: INSTALL_TIMEOUT_MS,
            maxChars: OUTPUT_LIMIT,
            signal: options.signal,
            ...(options.onOutput && { onStdout: options.onOutput, onStderr: options.onOutput }),
        });

        return outcome(
            run,
            windows ? windowsInstallCommand(windows) : installCommand(provider)!,
            INSTALL_TIMEOUT_MS,
            'installation',
            windows ? undefined : provider.installer?.explainFailure
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Reads the answer of a CLI whose check prints one JSON object with `latestVersion` and `updateAvailable` and an `error` that is empty (`grok update --check --json`:
 * `{"currentVersion":"1.0.98","latestVersion":"1.0.98","updateAvailable":false,"installer":"npm","channel":"stable","autoUpdate":null,"error":null}`).
 */
export function readCheckJson(output: string): UpdateCheck | undefined {
    let data: unknown;

    try {
        data = JSON.parse(output);
    } catch {
        return undefined;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return undefined;
    }

    const { latestVersion, updateAvailable, error } = data as Record<string, unknown>;

    return typeof latestVersion === 'string' && latestVersion && typeof updateAvailable === 'boolean' && !error
        ? { latestVersion, updateAvailable }
        : undefined;
}

/** Asks the CLI's own check (`ProviderUpdater.check`); rejects when it could not run or did not answer. */
export async function runCheck(provider: Provider, target: UpdaterTarget, signal: AbortSignal): Promise<UpdateCheck> {
    const check = provider.updater?.check;

    if (!check) {
        throw new Error('The provider has no check of its own');
    }

    const run = await runProgram(target.program, [...check.args], {
        env: target.env,
        cwd: target.cwd,
        timeoutMs: CHECK_TIMEOUT_MS,
        maxChars: OUTPUT_LIMIT,
        signal,
    });
    const answer = run.error || run.timedOut || run.code !== 0 ? undefined : check.read(run.stdout);

    if (!answer) {
        throw new Error('The check did not answer');
    }

    return answer;
}
