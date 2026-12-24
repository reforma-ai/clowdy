import { constants } from 'node:os';
import { basename } from 'node:path';

import type { Shell } from './shell';

export interface PtySpec {
    /** The program and its arguments. */
    cmd: string[];
    cwd: string;
    env: Record<string, string>;
    cols: number;
    rows: number;
    /** The program's output, in order. A chunk is only valid during the call: copy what is kept. */
    onData: (data: Uint8Array) => void;
    /** Once, after all the output: the program's exit code, or 128 plus the signal that ended it. */
    onExit: (exitCode: number) => void;
}

export interface Pty {
    readonly pid: number;
    write: (data: string | Uint8Array) => void;
    resize: (cols: number, rows: number) => void;
    /** Hangs the shell up, and kills it when it is still there after `graceMs`. */
    kill: (graceMs?: number) => void;
}

/** Starts a program on a pseudo-terminal. A seam for tests; `spawnPty` is the real one. */
export type SpawnPty = (spec: PtySpec) => Pty;

const KILL_GRACE_MS = 2000;
const FOREGROUND_PS_TIMEOUT_MS = 1000;

/** Whether `cmdLine` matches an idle instance of `shell` itself rather than a process that replaced it via `exec` or runs non-interactively (`-c` / script). */
function isIdleShellProcess(cmdLine: string, shell: Pick<Shell, 'file' | 'name' | 'args'>): boolean {
    const exact = [shell.file, ...shell.args].join(' ').trim();
    if (cmdLine === exact) return true;

    const match = /^(\S+)(?:\s+(.*))?$/.exec(cmdLine);
    if (!match) return false;

    const argv0 = match[1];
    const rest = (match[2] ?? '').trim();
    const exe = argv0.startsWith('-') ? argv0.slice(1) : argv0;
    const exeName = exe.includes('/') ? basename(exe) : exe;
    const base = basename(shell.file);

    if (argv0 !== shell.file && exeName !== base && exeName !== shell.name) return false;

    const expectedArgs = shell.args.join(' ').trim();
    return rest === expectedArgs || rest === '' || rest === '-l' || rest === '-i';
}

/**
 * Parses `ps -ww -o pgid=,tpgid=,stat=,args=` output: a shell is busy when the controlling terminal's foreground group differs from the shell's own group,
 * or when `exec` / a launched command replaced the root PTY shell process with another command or script.
 */
export function parseForegroundBusy(output: string, shell?: Pick<Shell, 'file' | 'name' | 'args'>): boolean {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(\S+)\s*(.*))?$/.exec(output.trim());
    if (!match) return false;

    const pgid = Number(match[1]);
    const tpgid = Number(match[2]);
    const stat = match[3];
    const cmdLine = match[4]?.trim() ?? '';

    if (!Number.isInteger(pgid) || !Number.isInteger(tpgid) || pgid <= 0 || tpgid <= 0) return false;
    if (stat?.startsWith('Z')) return false;
    if (tpgid !== pgid) return true;
    if (!shell || !cmdLine) return false;

    return !isIdleShellProcess(cmdLine, shell);
}

/** Whether the terminal's PTY root process `pid` is running a foreground command (either a child group or an `exec` replacement of `shell`). Always false on Windows or without a real process. */
export async function probeForegroundProcess(
    pid: number,
    shell?: Pick<Shell, 'file' | 'name' | 'args'>
): Promise<boolean> {
    if (process.platform === 'win32' || pid <= 1) {
        return false;
    }

    try {
        const proc = Bun.spawn(['ps', '-ww', '-o', 'pgid=,tpgid=,stat=,args=', '-p', String(pid)], {
            stdout: 'pipe',
            stderr: 'ignore',
        });
        const timer = setTimeout(() => {
            try {
                proc.kill('SIGKILL');
            } catch {
                // Already exited.
            }
        }, FOREGROUND_PS_TIMEOUT_MS);
        timer.unref?.();

        const [output, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]).finally(() =>
            clearTimeout(timer)
        );

        return exitCode === 0 && parseForegroundBusy(output, shell);
    } catch {
        return false;
    }
}

/**
 * A pseudo-terminal from Bun itself: `openpty` on macOS and Linux, ConPTY on Windows, with no native module and no second runtime to ship. The terminal is
 * given to `Bun.spawn` inline: one made first and passed in never becomes the child's controlling terminal (oven-sh/bun#33237), and then Ctrl+C, job control
 * and resizing do nothing.
 */
export const spawnPty: SpawnPty = ({ cmd, cwd, env, cols, rows, onData, onExit }) => {
    const proc = Bun.spawn(cmd, {
        cwd,
        env,
        terminal: { cols, rows, name: 'xterm-256color', data: (_terminal, data) => onData(data) },
    });
    const terminal = proc.terminal!;
    let ended = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const close = () => {
        try {
            terminal.close();
        } catch {
            // Already closed.
        }
    };

    void proc.exited.then(() => {
        ended = true;
        clearTimeout(killTimer);
        // Closing frees the descriptor of the PTY's master, which Bun keeps open until it is asked.
        close();

        const signal = proc.signalCode ? constants.signals[proc.signalCode] : undefined;

        onExit(proc.exitCode ?? (signal === undefined ? 1 : 128 + signal));
    });

    return {
        pid: proc.pid,
        write(data) {
            if (!ended && !terminal.closed) {
                terminal.write(data);
            }
        },
        resize(newCols, newRows) {
            if (!ended && !terminal.closed) {
                terminal.resize(newCols, newRows);
            }
        },
        kill(graceMs = KILL_GRACE_MS) {
            if (ended || killTimer !== undefined) {
                return;
            }

            // Hang-up first: an interactive shell ignores SIGTERM, and closing the master hangs up its foreground jobs too. On Windows closing
            // before the process is gone can block, so the process goes first.
            proc.kill('SIGHUP');
            close();
            killTimer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
            killTimer.unref?.();
        },
    };
};
