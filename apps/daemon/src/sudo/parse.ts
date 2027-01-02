import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from 'node:fs';

import { CARRY_NATIVE } from '../cli/git-carry';
import { invalid } from '../errors';

export { CARRY_NATIVE };

/** Binary WebSocket frame channel tags shared between `SudoService` and `clowdy sudo-carry`. */
export const SUDO_CHANNEL_STDIN = 0x00;
export const SUDO_CHANNEL_STDOUT = 0x01;
export const SUDO_CHANNEL_STDERR = 0x02;

/** Bidirectional credit-based flow-control window shared between `SudoService` and `clowdy sudo-carry`. */
export const SUDO_FLOW_WINDOW_BYTES = 1024 * 1024;
export const SUDO_FLOW_RESUME_BYTES = 512 * 1024;
export const SUDO_FLOW_ACK_BATCH_BYTES = 64 * 1024;

/** Header prefix written into `<dataDir>/bin/sudo` by `cli/shim.ts`, used to avoid re-invoking any Clowdy shim. */
export const SUDO_SHIM_HEADER = 'The sudo wrapper of the Clowdy daemon, written again at every start: do not edit';

/** Trusted system paths searched before `PATH` when locating the real setuid `sudo` binary. */
export const TRUSTED_SUDO_PATHS = [
    '/usr/bin/sudo',
    '/bin/sudo',
    '/usr/local/bin/sudo',
    '/usr/sbin/sudo',
    '/sbin/sudo',
] as const;

function isSudoShimFile(path: string): boolean {
    let fd: number | undefined;
    try {
        fd = openSync(path, 'r');
        const buf = Buffer.alloc(256);
        const bytes = readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, bytes).toString('utf8');
        return text.startsWith(`#!/bin/sh\n# ${SUDO_SHIM_HEADER}`);
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // Ignore close failure.
            }
        }
    }
}

/**
 * Verifies that `candidate` resolves (after `realpath`) to a regular executable file owned by root (`uid === 0`),
 * with the setuid bit set (`0o4000`), not group- or world-writable (`0o022`), and not a Clowdy shim.
 */
export function verifyTrustedSudoBinary(candidate: string): string | undefined {
    let resolved: string;
    try {
        resolved = realpathSync(candidate);
    } catch {
        return undefined;
    }
    try {
        const st = statSync(resolved);
        if (!st.isFile()) return undefined;
        if (st.uid !== 0) return undefined;
        if ((st.mode & 0o4000) === 0) return undefined;
        if ((st.mode & 0o022) !== 0) return undefined;
        accessSync(resolved, constants.X_OK);
    } catch {
        return undefined;
    }
    if (isSudoShimFile(resolved)) return undefined;
    return resolved;
}

/** A parsed `sudo` invocation that Clowdy will execute after user approval. */
export interface SudoInvocation {
    targetUser: string;
    sudoFlags: string[];
    envAssignments: string[];
    /** Whether `-E`/`--preserve-env` (`'all'`) or `--preserve-env=LIST` (`string[]`) was requested. */
    preserveEnv: 'none' | 'all' | string[];
    commandArgs: string[];
    displayCommand: string;
    cwd: string;
}

const MAX_DISPLAY_COMMAND_CHARS = 4096;

/** Short options that perform informational or non-interactive actions and pass through to native `sudo`. */
const NATIVE_SHORT_FLAGS = new Set(['n', 'h', 'V', 'k', 'K', 'v', 'l']);

/** Long options that perform informational or non-interactive actions and pass through to native `sudo`. */
const NATIVE_LONG_FLAGS = new Set([
    '--non-interactive',
    '--help',
    '--version',
    '--reset-timestamp',
    '--remove-timestamp',
    '--validate',
    '--list',
]);

/** Short options rejected because they conflict with daemon stdin handling or start interactive/detached sessions. */
const REJECTED_SHORT_FLAGS = new Map<string, string>([
    ['A', '-A (--askpass)'],
    ['S', '-S (--stdin)'],
    ['p', '-p (--prompt)'],
    ['i', '-i (--login)'],
    ['s', '-s (--shell)'],
    ['e', '-e (--edit)'],
    ['b', '-b (--background)'],
]);

/** Long options rejected for the same reason. */
const REJECTED_LONG_FLAGS = new Map<string, string>([
    ['--askpass', '--askpass (-A)'],
    ['--stdin', '--stdin (-S)'],
    ['--prompt', '--prompt (-p)'],
    ['--login', '--login (-i)'],
    ['--shell', '--shell (-s)'],
    ['--edit', '--edit (-e)'],
    ['--background', '--background (-b)'],
]);

const BOOLEAN_SHORT_FLAGS = new Set(['E', 'H', 'P']);

/** Unicode bidirectional override/isolate/control marks that could visually reorder or disguise text in the dialog. */
const BIDI_CHAR_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in sudo flags and working directory
const ALL_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters except tab and newline in command arguments
const UNSAFE_ARG_CONTROL_CHAR_RE = /[\x00-\x08\x0B-\x1F\x7F]/;

export const SUDO_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RESTRICTED_ENV_NAMES = new Set([
    'IFS',
    'BASH_ENV',
    'ENV',
    'PATH',
    'CDPATH',
    'SHELLOPTS',
    'BASHOPTS',
    'PS4',
    'PROMPT_COMMAND',
    'PYTHONSTARTUP',
    'PYTHONPATH',
    'NODE_OPTIONS',
    'PERL5OPT',
    'RUBYOPT',
]);

/** Environment variable names that may never be set or preserved through Clowdy sudo approval. */
export function isRestrictedSudoEnvName(name: string): boolean {
    const upper = name.toUpperCase();
    return (
        RESTRICTED_ENV_NAMES.has(upper) ||
        upper.startsWith('SUDO_') ||
        upper.startsWith('LD_') ||
        upper.startsWith('DYLD_') ||
        upper.startsWith('CLOWDY_')
    );
}

function assertSafeText(value: string, label: string, allowTabsAndNewlines: boolean): void {
    if (BIDI_CHAR_RE.test(value)) {
        throw invalid(`${label} contains unsupported Unicode directional characters`);
    }
    const controlRe = allowTabsAndNewlines ? UNSAFE_ARG_CONTROL_CHAR_RE : ALL_CONTROL_CHAR_RE;
    if (controlRe.test(value)) {
        throw invalid(`${label} contains unsupported control characters`);
    }
}

function formatArg(arg: string): string {
    if (arg.length === 0) return "''";
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
    if (/[\t\n]/.test(arg)) {
        const escaped = arg
            .replaceAll('\\', '\\\\')
            .replaceAll("'", "\\'")
            .replaceAll('\n', '\\n')
            .replaceAll('\t', '\\t');
        return `$'${escaped}'`;
    }
    return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildDisplayCommand(
    sudoFlags: readonly string[],
    envAssignments: readonly string[],
    commandArgs: readonly string[]
): string {
    const rendered = ['sudo', ...sudoFlags, ...envAssignments, ...commandArgs].map(formatArg).join(' ');
    if (rendered.length > MAX_DISPLAY_COMMAND_CHARS) {
        throw invalid(
            `sudo command exceeds the ${MAX_DISPLAY_COMMAND_CHARS}-character limit to display safely for approval`
        );
    }
    return rendered;
}

function parsePreserveEnvList(list: string): string[] {
    const names = list
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    if (names.length === 0) {
        throw invalid('sudo option --preserve-env requires at least one variable name');
    }
    for (const name of names) {
        if (!SUDO_ENV_NAME_RE.test(name)) {
            throw invalid(`sudo option --preserve-env contains invalid variable name "${name}"`);
        }
        if (isRestrictedSudoEnvName(name)) {
            throw invalid(`sudo option --preserve-env cannot preserve ${name}`);
        }
    }
    return names;
}

function assertCloseFrom(value: string): void {
    if (!/^\d+$/.test(value)) {
        throw invalid(`sudo option -C requires a non-negative integer, got "${value}"`);
    }
}

function takeValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
    const value = args[index + 1];
    if (value === undefined || value.length === 0) {
        throw invalid(`sudo option ${flag} requires a value`);
    }
    assertSafeText(value, `sudo option ${flag}`, false);
    return { value, nextIndex: index + 1 };
}

/**
 * Parses `sudo` command-line arguments.
 * - Returns `undefined` when the invocation is informational or explicitly non-interactive (`-n`, `-h`, `-V`, `-k`, `-K`, `-v`, `-l`),
 *   so the shim executes the native `sudo` binary directly.
 * - Throws a `CommandError('invalid', ...)` when dangerous/conflicting flags, restricted env vars, spoofing characters,
 *   overlong commands, or empty commands are given.
 */
export function parseSudoInvocation(args: readonly string[], cwd: string): SudoInvocation | undefined {
    assertSafeText(cwd, 'Working directory', false);

    let targetUser = 'root';
    const sudoFlags: string[] = [];
    const envAssignments: string[] = [];
    let preserveEnvAll = false;
    const preserveEnvList = new Set<string>();
    let index = 0;
    let sawDoubleDash = false;

    for (; index < args.length; index++) {
        const word = args[index]!;

        if (word === '--') {
            sawDoubleDash = true;
            index++;
            break;
        }

        if (!word.startsWith('-') || word === '-') {
            break;
        }

        if (word.startsWith('--')) {
            const eq = word.indexOf('=');
            const flag = eq >= 0 ? word.slice(0, eq) : word;
            const inlineValue = eq >= 0 ? word.slice(eq + 1) : undefined;

            if (NATIVE_LONG_FLAGS.has(flag)) {
                return undefined;
            }

            const rejected = REJECTED_LONG_FLAGS.get(flag);
            if (rejected) {
                throw invalid(`sudo option ${rejected} is not supported through Clowdy sudo approval`);
            }

            if (flag === '--user') {
                if (inlineValue !== undefined) {
                    if (!inlineValue) throw invalid('sudo option --user requires a value');
                    assertSafeText(inlineValue, 'sudo option --user', false);
                    targetUser = inlineValue;
                    sudoFlags.push('-u', inlineValue);
                } else {
                    const taken = takeValue(args, index, '--user');
                    targetUser = taken.value;
                    sudoFlags.push('-u', taken.value);
                    index = taken.nextIndex;
                }
                continue;
            }

            if (flag === '--group') {
                if (inlineValue !== undefined) {
                    if (!inlineValue) throw invalid('sudo option --group requires a value');
                    assertSafeText(inlineValue, 'sudo option --group', false);
                    sudoFlags.push('-g', inlineValue);
                } else {
                    const taken = takeValue(args, index, '--group');
                    sudoFlags.push('-g', taken.value);
                    index = taken.nextIndex;
                }
                continue;
            }

            if (flag === '--preserve-env') {
                if (inlineValue !== undefined) {
                    assertSafeText(inlineValue, 'sudo option --preserve-env', false);
                    for (const name of parsePreserveEnvList(inlineValue)) {
                        preserveEnvList.add(name);
                    }
                    sudoFlags.push(`--preserve-env=${inlineValue}`);
                } else {
                    preserveEnvAll = true;
                    sudoFlags.push('-E');
                }
                continue;
            }

            if (flag === '--set-home') {
                if (inlineValue !== undefined) throw invalid('sudo option --set-home does not take a value');
                sudoFlags.push('-H');
                continue;
            }

            if (flag === '--preserve-groups') {
                if (inlineValue !== undefined) throw invalid('sudo option --preserve-groups does not take a value');
                sudoFlags.push('-P');
                continue;
            }

            if (flag === '--close-from') {
                if (inlineValue !== undefined) {
                    assertSafeText(inlineValue, 'sudo option --close-from', false);
                    assertCloseFrom(inlineValue);
                    sudoFlags.push('-C', inlineValue);
                } else {
                    const taken = takeValue(args, index, '--close-from');
                    assertCloseFrom(taken.value);
                    sudoFlags.push('-C', taken.value);
                    index = taken.nextIndex;
                }
                continue;
            }

            throw invalid(`Unsupported sudo option: ${flag}`);
        }

        // Short flag or short flag cluster (e.g. `-u`, `-uroot`, `-HE`, `-nv`).
        for (let pos = 1; pos < word.length; pos++) {
            const ch = word[pos]!;

            if (NATIVE_SHORT_FLAGS.has(ch)) {
                return undefined;
            }

            const rejected = REJECTED_SHORT_FLAGS.get(ch);
            if (rejected) {
                throw invalid(`sudo option ${rejected} is not supported through Clowdy sudo approval`);
            }

            if (BOOLEAN_SHORT_FLAGS.has(ch)) {
                if (ch === 'E') preserveEnvAll = true;
                sudoFlags.push(`-${ch}`);
                continue;
            }

            if (ch === 'u' || ch === 'g' || ch === 'C') {
                const rest = word.slice(pos + 1);
                let value: string;
                if (rest.length > 0) {
                    assertSafeText(rest, `sudo option -${ch}`, false);
                    value = rest;
                } else {
                    const taken = takeValue(args, index, `-${ch}`);
                    value = taken.value;
                    index = taken.nextIndex;
                }
                if (ch === 'C') assertCloseFrom(value);
                if (ch === 'u') targetUser = value;
                sudoFlags.push(`-${ch}`, value);
                break;
            }

            throw invalid(`Unsupported sudo option: -${ch}`);
        }
    }

    // Collect leading `NAME=VALUE` environment assignments before the command (not after `--`).
    if (!sawDoubleDash) {
        for (; index < args.length; index++) {
            const word = args[index]!;
            const eq = word.indexOf('=');
            if (eq <= 0) break;
            const name = word.slice(0, eq);
            if (!SUDO_ENV_NAME_RE.test(name)) break;
            if (isRestrictedSudoEnvName(name)) {
                throw invalid(`sudo cannot set restricted environment variable ${name}`);
            }
            assertSafeText(word, `sudo environment assignment ${name}`, true);
            envAssignments.push(word);
        }
    }

    const commandArgs = args.slice(index);
    if (commandArgs.length === 0 || commandArgs[0]!.length === 0) {
        throw invalid('sudo requires a command to run; interactive shells are not supported');
    }

    for (const arg of commandArgs) {
        assertSafeText(arg, 'sudo command', true);
    }

    const preserveEnv: 'none' | 'all' | string[] = preserveEnvAll
        ? 'all'
        : preserveEnvList.size > 0
          ? [...preserveEnvList]
          : 'none';

    return {
        targetUser,
        sudoFlags,
        envAssignments,
        preserveEnv,
        commandArgs,
        displayCommand: buildDisplayCommand(sudoFlags, envAssignments, commandArgs),
        cwd,
    };
}
